import { Secp256k1PrivateKeyExportable } from '@atcute/crypto';

import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import { INVALID_LOGS, VALID_LOGS, getAuditLog } from './_test-util/audit-logs.ts';
import { OTHER_DID, createIdentity } from './_test-util/identity.ts';
import { DISPUTE_WINDOW } from './constants.ts';
import { toDocumentData } from './document.ts';
import { GenesisHashError, InvalidHashError } from './errors.ts';
import {
	buildTombstoneOperation,
	buildUpdateOperation,
	getOperationCid,
	signOperation,
} from './operations.ts';
import type * as t from './types.ts';
import {
	type VerifiedAuditEntry,
	getDisputeCandidates,
	isDisputePeriodActive,
	verifyAuditLog,
	verifyNextEntry,
	verifyOperation,
} from './verify.ts';

const cidsOf = (entries: readonly t.AuditEntry[]): string[] => entries.map((entry) => entry.cid);

const offsetTime = (timestamp: string, offset: number): string => {
	return new Date(Date.parse(timestamp) + offset).toISOString();
};

const NOW = '2025-07-30T00:00:00.000Z';

describe('verifyAuditLog()', () => {
	it.each(VALID_LOGS)('accepts %s and agrees on which operations are nullified', async (name) => {
		const log = getAuditLog(name);
		const { did } = log[0]!;
		const result = await verifyAuditLog(did, log);

		const canonical = log.filter((entry) => !entry.nullified);
		const nullified = log.filter((entry) => entry.nullified);

		expect(cidsOf(result.canonical)).toEqual(cidsOf(canonical));
		expect(cidsOf(result.nullified).toSorted()).toEqual(cidsOf(nullified).toSorted());
		expect(result.canonical.every((entry) => !entry.nullified)).toBe(true);
		expect(result.nullified.every((entry) => entry.nullified)).toBe(true);

		expect(result.did).toBe(did);
		expect(result.genesis).toMatchObject(log[0]!);
		expect(result.head).toMatchObject(canonical.at(-1)!);
		expect(result.data).toEqual(toDocumentData(did, canonical.at(-1)!.operation));
	});

	it.each(INVALID_LOGS)('rejects %s', async (name) => {
		const errors: Record<string, object> = {
			log_invalid_nullification_reused_key: { name: 'InvalidSignatureError' },
			log_invalid_nullification_too_slow: { name: 'LateDisputeError' },
			log_invalid_sig_b64_newline: { name: 'InvalidSignatureError' },
			log_invalid_sig_b64_padding_bits: { name: 'InvalidSignatureError' },
			log_invalid_sig_b64_padding_chars: { name: 'InvalidSignatureError' },
			log_invalid_sig_der: { name: 'InvalidSignatureError' },
			log_invalid_sig_k256_high_s: { name: 'InvalidSignatureError' },
			log_invalid_sig_p256_high_s: { name: 'InvalidSignatureError' },
			log_invalid_update_nullified: { name: 'ImproperOperationError', reason: 'prev op not in history' },
			log_invalid_update_tombstoned: { name: 'ImproperOperationError', reason: 'did is tombstoned' },
		};

		const log = getAuditLog(name);
		await expect(verifyAuditLog(log[0]!.did, log)).rejects.toMatchObject(errors[name]!);
	});

	it('rejects a dispute made any later than 72 hours', async () => {
		// timestamps are assigned by the server, so they aren't covered by the signature
		const log = getAuditLog('log_nullification_at_exactly_72h');
		const dispute = log.at(-1)!;
		dispute.createdAt = offsetTime(dispute.createdAt, 1);

		await expect(verifyAuditLog(log[0]!.did, log)).rejects.toMatchObject({
			name: 'LateDisputeError',
			lapsed: DISPUTE_WINDOW + 1,
		});
	});

	it('rejects a genesis operation belonging to another DID', async () => {
		const log = getAuditLog('log_bskyapp');
		for (const entry of log) {
			entry.did = OTHER_DID;
		}

		await expect(verifyAuditLog(OTHER_DID, log)).rejects.toThrow(GenesisHashError);
	});

	it.each([
		['genesis operation', 0],
		['later operation', 1],
	])('rejects a %s that does not match its CID', async (_name, index) => {
		const log = getAuditLog('log_bskyapp');
		log[index]!.cid = 'bafyreidswhiwi4ljkl4es4vwqhkas3spmmktortqbp6lkrb5v7qqdfr3mm';

		await expect(verifyAuditLog(log[0]!.did, log)).rejects.toThrow(InvalidHashError);
	});

	it.each<[name: string, alter: (log: t.AuditEntry[]) => t.AuditEntry[], reason: string]>([
		[
			'starts with a tombstone',
			(log) => [{ ...getAuditLog('log_tombstone').at(-1)!, did: log[0]!.did }, ...log.slice(1)],
			'expected genesis op to not be tombstone',
		],
		['starts midway', (log) => log.slice(1), 'expected null prev on genesis op'],
		['has two genesis operations', (log) => [log[0]!, log[0]!], 'expected prev op'],
		['skips an operation', (log) => [log[0]!, ...log.slice(2)], 'prev op not in history'],
		[
			'has an entry of another DID',
			(log) => log.with(1, { ...log[1]!, did: OTHER_DID }),
			'entry belongs to another did',
		],
		[
			'has an invalid timestamp',
			(log) => log.with(1, { ...log[1]!, createdAt: 'yesterday' }),
			'invalid timestamp',
		],
		[
			'has two entries at the same time',
			(log) => log.with(1, { ...log[1]!, createdAt: log[0]!.createdAt }),
			'expected timestamp to be later than the last op',
		],
		[
			'claims an operation in effect is nullified',
			(log) => log.with(1, { ...log[1]!, nullified: true }),
			'expected op to not be nullified',
		],
	])('rejects a log which %s', async (_name, alter, reason) => {
		const log = getAuditLog('log_legacy_dholms');

		await expect(verifyAuditLog(log[0]!.did, alter(log))).rejects.toMatchObject({
			name: 'ImproperOperationError',
			reason,
		});
	});

	it('rejects a log hiding that an operation is nullified', async () => {
		const log = getAuditLog('log_nullification');
		for (const entry of log) {
			entry.nullified = false;
		}

		await expect(verifyAuditLog(log[0]!.did, log)).rejects.toMatchObject({
			name: 'ImproperOperationError',
			reason: 'expected op to be nullified',
		});
	});

	it('rejects an empty log', async () => {
		await expect(verifyAuditLog(OTHER_DID, [])).rejects.toMatchObject({
			name: 'PlcError',
			message: 'audit log is empty',
		});
	});
});

describe('verifyNextEntry()', () => {
	it('verifies operations as they come in', async () => {
		const { did, genesis, rotationKeys, high, low } = await createIdentity();

		const first = await verifyNextEntry(did, [], { operation: genesis, createdAt: NOW });
		expect(first.entry).toEqual({
			did,
			operation: genesis,
			cid: getOperationCid(genesis),
			nullified: false,
			createdAt: NOW,
			allowedSigners: rotationKeys,
			signedBy: rotationKeys[2],
		});

		const tombstone = await signOperation(buildTombstoneOperation(genesis), low);
		const second = await verifyNextEntry(did, first.canonical, {
			operation: tombstone,
			createdAt: offsetTime(NOW, 1),
		});
		expect(second.canonical).toEqual([first.entry, second.entry]);
		expect(second.nullified).toEqual([]);

		// disputes follow the last operation to keep
		const [candidate] = getDisputeCandidates(second.canonical, rotationKeys[0]!, Date.parse(NOW));
		assert(candidate !== undefined);

		const dispute = await signOperation(
			buildUpdateOperation(candidate.base.operation, () => ({ rotationKeys: [rotationKeys[0]!] })),
			high,
		);
		const third = await verifyNextEntry(did, second.canonical, {
			operation: dispute,
			createdAt: offsetTime(NOW, 2),
		});
		expect(third.canonical).toEqual([first.entry, third.entry]);
		expect(third.nullified).toEqual([{ ...second.entry, nullified: true }]);
		expect(third.entry.allowedSigners).toEqual(rotationKeys.slice(0, 2));
	});

	it('rejects disputes from a key of equal or lower priority', async () => {
		const { did, genesis, middle, low } = await createIdentity();

		const { canonical: base } = await verifyNextEntry(did, [], { operation: genesis, createdAt: NOW });
		const { canonical } = await verifyNextEntry(did, base, {
			operation: await signOperation(buildTombstoneOperation(genesis), middle),
			createdAt: offsetTime(NOW, 1),
		});

		const update = buildUpdateOperation(genesis, () => ({ alsoKnownAs: ['at://alice.test'] }));

		for (const key of [middle, low]) {
			const operation = await signOperation(update, key);

			await expect(
				verifyNextEntry(did, canonical, { operation, createdAt: offsetTime(NOW, 2) }),
			).rejects.toMatchObject({ name: 'InvalidSignatureError' });
		}
	});

	it('rejects disputes if the disputed operation was not signed by a rotation key', async () => {
		const { did, genesis, high, low } = await createIdentity();

		const { canonical: base } = await verifyNextEntry(did, [], { operation: genesis, createdAt: NOW });
		const { canonical } = await verifyNextEntry(did, base, {
			operation: await signOperation(buildTombstoneOperation(genesis), low),
			createdAt: offsetTime(NOW, 1),
		});

		canonical[1]!.signedBy = 'did:key:unknown';

		const operation = await signOperation(
			buildUpdateOperation(genesis, () => ({})),
			high,
		);
		await expect(
			verifyNextEntry(did, canonical, { operation, createdAt: offsetTime(NOW, 2) }),
		).rejects.toMatchObject({ name: 'InvalidSignatureError', allowedSigners: [] });
	});
});

describe('verifyOperation()', () => {
	it('returns the key which signed the operation', async () => {
		const { genesis, rotationKeys, middle } = await createIdentity();
		const op = await signOperation(buildTombstoneOperation(genesis), middle);

		expect(await verifyOperation(genesis, op)).toBe(rotationKeys[1]);
	});

	it('allows a key to remove itself, but not to add itself', async () => {
		const { genesis, rotationKeys, low } = await createIdentity();
		const outsider = await Secp256k1PrivateKeyExportable.createKeypair();

		const removal = buildUpdateOperation(genesis, () => ({ rotationKeys: [rotationKeys[0]!] }));
		expect(await verifyOperation(genesis, await signOperation(removal, low))).toBe(rotationKeys[2]);

		const outsiderKey = await outsider.exportPublicKey('did');
		const addition = buildUpdateOperation(genesis, () => ({ rotationKeys: [outsiderKey] }));
		await expect(verifyOperation(genesis, await signOperation(addition, outsider))).rejects.toMatchObject({
			name: 'InvalidSignatureError',
			allowedSigners: rotationKeys,
		});
	});

	it('rejects an operation following something else', async () => {
		const { genesis, low } = await createIdentity();
		const update = await signOperation(
			buildUpdateOperation(genesis, () => ({ alsoKnownAs: ['at://alice.test'] })),
			low,
		);
		const next = await signOperation(buildTombstoneOperation(update), low);

		await expect(verifyOperation(genesis, next)).rejects.toMatchObject({
			reason: 'prev does not match the base op',
		});
		await expect(verifyOperation(genesis, genesis)).rejects.toMatchObject({
			reason: 'prev does not match the base op',
		});
	});

	it('rejects an operation following a tombstone', async () => {
		const { genesis, low } = await createIdentity();
		const tombstone = await signOperation(buildTombstoneOperation(genesis), low);
		const next = await signOperation({ type: 'plc_tombstone', prev: getOperationCid(tombstone) }, low);

		await expect(verifyOperation(tombstone, next)).rejects.toMatchObject({ reason: 'did is tombstoned' });
	});
});

describe('disputes', () => {
	const HIGH = 'did:key:high';
	const MIDDLE = 'did:key:middle';
	const LOW = 'did:key:low';
	const KEYS: t.DidKeyString[] = [HIGH, MIDDLE, LOW];

	const now = Date.parse(NOW);

	const createEntry = (
		signedBy: t.DidKeyString,
		offset: number,
		rotationKeys = KEYS,
	): VerifiedAuditEntry<t.Operation> => ({
		did: OTHER_DID,
		operation: {
			type: 'plc_operation',
			prev: null,
			alsoKnownAs: [],
			rotationKeys,
			verificationMethods: {},
			services: {},
			sig: '',
		},
		cid: 'bafyreidswhiwi4ljkl4es4vwqhkas3spmmktortqbp6lkrb5v7qqdfr3mm',
		nullified: false,
		createdAt: offsetTime(NOW, offset),
		allowedSigners: rotationKeys,
		signedBy,
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('uses the current time by default', () => {
		const canonical = [createEntry(HIGH, -1), createEntry(LOW, 0)];

		vi.useFakeTimers({ now: now + DISPUTE_WINDOW });
		expect(isDisputePeriodActive(canonical[1]!)).toBe(true);
		expect(getDisputeCandidates(canonical, HIGH)).toHaveLength(1);

		vi.setSystemTime(now + DISPUTE_WINDOW + 1);
		expect(isDisputePeriodActive(canonical[1]!)).toBe(false);
		expect(getDisputeCandidates(canonical, HIGH)).toHaveLength(0);
	});

	it('allows a dispute for up to 72 hours', () => {
		expect(isDisputePeriodActive(createEntry(LOW, 0), now)).toBe(true);
		expect(isDisputePeriodActive(createEntry(LOW, -DISPUTE_WINDOW), now)).toBe(true);
		expect(isDisputePeriodActive(createEntry(LOW, -DISPUTE_WINDOW - 1), now)).toBe(false);
	});

	it.each<[key: t.DidKeyString, signedBy: t.DidKeyString, expected: number]>([
		[HIGH, MIDDLE, 1],
		[HIGH, LOW, 1],
		[MIDDLE, MIDDLE, 0],
		[LOW, MIDDLE, 0],
		['did:key:unknown', LOW, 0],
		[HIGH, 'did:key:unknown', 0],
	])('decides whether %s can dispute an operation signed by %s: %i', (key, signedBy, expected) => {
		const canonical = [createEntry(HIGH, -1), createEntry(signedBy, 0)];

		expect(getDisputeCandidates(canonical, key, now)).toHaveLength(expected);
	});

	it('ranks keys by the operation before the disputed one', () => {
		const canonical = [createEntry(HIGH, -1), createEntry(LOW, 0, [LOW])];

		expect(getDisputeCandidates(canonical, HIGH, now)).toHaveLength(1);
	});

	it('finds the operations a key can still dispute', () => {
		const canonical = [
			createEntry(LOW, -DISPUTE_WINDOW - 2),
			createEntry(LOW, -DISPUTE_WINDOW - 1),
			createEntry(LOW, -DISPUTE_WINDOW),
			createEntry(HIGH, -1),
			createEntry(MIDDLE, 0),
		];

		const oldest = { base: canonical[1], disputed: canonical[2], expiresAt: now };
		const latest = { base: canonical[3], disputed: canonical[4], expiresAt: now + DISPUTE_WINDOW };

		expect(getDisputeCandidates(canonical, HIGH, now)).toEqual([oldest, latest]);
		expect(getDisputeCandidates(canonical, MIDDLE, now)).toEqual([oldest]);
		expect(getDisputeCandidates(canonical, LOW, now)).toEqual([]);
	});
});
