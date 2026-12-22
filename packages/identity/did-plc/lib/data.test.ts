import { afterEach, describe, expect, it, vi } from 'vitest';

import { INVALID_LOGS, VALID_LOGS, getAuditLog } from './_test-util/audit-logs.ts';
import { DISPUTE_WINDOW } from './constants.ts';
import {
	getDisputeCandidates,
	isAuthorizedForDispute,
	isDisputePeriodActive,
	processIndexedEntryLog,
	validateIncomingOp,
} from './data.ts';
import { GenesisHashError, InvalidHashError } from './errors.ts';
import type * as t from './types.ts';

const cidsOf = (entries: t.IndexedEntry[]): string[] => entries.map((entry) => entry.cid);

const offsetTime = (timestamp: string, offset: number): string => {
	return new Date(new Date(timestamp).getTime() + offset).toISOString();
};

const DID_KEY: t.DidKeyString = 'did:key:zQ3shhCGUqDKjStzuDxPkTxN6ujddP4RkEKJJouJGRRkaLGbg';

describe('processIndexedEntryLog()', () => {
	it.each(VALID_LOGS)('accepts %s and agrees on which operations are nullified', async (name) => {
		const log = getAuditLog(name);
		const { canonical, nullified } = await processIndexedEntryLog(log[0].did, log);

		expect(cidsOf(canonical)).toEqual(cidsOf(log.filter((entry) => !entry.nullified)));
		expect(cidsOf(nullified).toSorted()).toEqual(cidsOf(log.filter((entry) => entry.nullified)).toSorted());
	});

	it.each(INVALID_LOGS)('rejects %s', async (name) => {
		const errors: Record<string, object> = {
			log_invalid_nullification_reused_key: { name: 'InvalidSignatureError' },
			log_invalid_nullification_too_slow: { name: 'LateDisputeError' },
			log_invalid_sig_b64_newline: { name: 'SyntaxError' },
			log_invalid_sig_b64_padding_bits: { name: 'SyntaxError' },
			log_invalid_sig_b64_padding_chars: { name: 'SyntaxError' },
			log_invalid_sig_der: { name: 'InvalidSignatureError' },
			log_invalid_sig_k256_high_s: { name: 'InvalidSignatureError' },
			log_invalid_sig_p256_high_s: { name: 'InvalidSignatureError' },
			log_invalid_update_nullified: { name: 'ImproperOperationError', reason: 'prev op not in history' },
			log_invalid_update_tombstoned: { name: 'ImproperOperationError', reason: 'did is tombstoned' },
		};

		const log = getAuditLog(name);
		await expect(processIndexedEntryLog(log[0].did, log)).rejects.toMatchObject(errors[name]!);
	});

	it('rejects a dispute made any later than 72 hours', async () => {
		// timestamps are assigned by the server, so they aren't covered by the signature
		const log = getAuditLog('log_nullification_at_exactly_72h');
		const dispute = log.at(-1)!;
		dispute.createdAt = offsetTime(dispute.createdAt, 1);

		await expect(processIndexedEntryLog(log[0].did, log)).rejects.toMatchObject({
			name: 'LateDisputeError',
			lapsed: DISPUTE_WINDOW + 1,
		});
	});

	it('rejects a genesis operation belonging to another DID', async () => {
		const log = getAuditLog('log_bskyapp');

		await expect(processIndexedEntryLog('did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', log)).rejects.toThrow(
			GenesisHashError,
		);
	});

	it.each([
		['genesis operation', 0],
		['later operation', 1],
	])('rejects a %s that does not match its CID', async (_name, index) => {
		const log = getAuditLog('log_bskyapp');
		log[index]!.cid = 'bafyreidswhiwi4ljkl4es4vwqhkas3spmmktortqbp6lkrb5v7qqdfr3mm';

		await expect(processIndexedEntryLog(log[0].did, log)).rejects.toThrow(InvalidHashError);
	});

	it.each([
		[
			'starts with a tombstone',
			(log: t.IndexedEntryLog) => [getAuditLog('log_tombstone').at(-1)!, ...log.slice(1)],
			'expected genesis op to not be tombstone',
		],
		['starts midway', (log: t.IndexedEntryLog) => log.slice(1), 'expected null prev on genesis op'],
		['has two genesis operations', (log: t.IndexedEntryLog) => [log[0], log[0]], 'expected prev op'],
		['skips an operation', (log: t.IndexedEntryLog) => [log[0], ...log.slice(2)], 'prev op not in history'],
	])('rejects a log which %s', async (_name, alter, reason) => {
		const log = getAuditLog('log_legacy_dholms');
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately malformed
		const altered = alter(log) as t.IndexedEntryLog;

		await expect(processIndexedEntryLog(log[0].did, altered)).rejects.toMatchObject({
			name: 'ImproperOperationError',
			reason,
		});
	});
});

const createEntry = (
	rotationKeys: t.DidKeyString[],
	signedBy: t.DidKeyString,
	createdAt: string,
): t.IndexedEntryWithSigner<t.Operation> => ({
	did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa',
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
	createdAt,
	allowedSigners: rotationKeys,
	signedBy,
});

describe('disputes', () => {
	const HIGH = 'did:key:high';
	const MIDDLE = 'did:key:middle';
	const LOW = 'did:key:low';
	const KEYS: t.DidKeyString[] = [HIGH, MIDDLE, LOW];
	const NOW = '2025-07-30T00:00:00.000Z';

	afterEach(() => {
		vi.useRealTimers();
	});

	it('allows a dispute for up to 72 hours', () => {
		const now = new Date(NOW).getTime();
		const entry = (offset: number) => createEntry(KEYS, LOW, offsetTime(NOW, offset));

		expect(isDisputePeriodActive(entry(0), now)).toBe(true);
		expect(isDisputePeriodActive(entry(-DISPUTE_WINDOW), now)).toBe(true);
		expect(isDisputePeriodActive(entry(-DISPUTE_WINDOW - 1), now)).toBe(false);
	});

	it.each<[key: t.DidKeyString, signedBy: t.DidKeyString, expected: boolean]>([
		[HIGH, MIDDLE, true],
		[HIGH, LOW, true],
		[MIDDLE, MIDDLE, false],
		[LOW, MIDDLE, false],
		['did:key:unknown', LOW, false],
		[HIGH, 'did:key:unknown', false],
	])('decides whether %s can dispute an operation signed by %s: %s', (key, signedBy, expected) => {
		const base = createEntry(KEYS, HIGH, NOW);
		const disputed = createEntry(KEYS, signedBy, NOW);

		expect(isAuthorizedForDispute(base, disputed, key)).toBe(expected);
	});

	it('ranks keys by the operation before the disputed one', () => {
		const base = createEntry(KEYS, HIGH, NOW);
		const disputed = createEntry([LOW], LOW, NOW);

		expect(isAuthorizedForDispute(base, disputed, HIGH)).toBe(true);
	});

	it('finds the operations a key can still dispute', () => {
		vi.useFakeTimers({ now: new Date(NOW) });

		const canonical = [
			createEntry(KEYS, LOW, offsetTime(NOW, -DISPUTE_WINDOW - 2)),
			createEntry(KEYS, LOW, offsetTime(NOW, -DISPUTE_WINDOW - 1)),
			createEntry(KEYS, LOW, offsetTime(NOW, -DISPUTE_WINDOW)),
			createEntry(KEYS, HIGH, offsetTime(NOW, -1)),
			createEntry(KEYS, MIDDLE, NOW),
		];

		expect(getDisputeCandidates(canonical, HIGH)).toEqual([
			{ base: canonical[1], disputed: canonical[2] },
			{ base: canonical[3], disputed: canonical[4] },
		]);
		expect(getDisputeCandidates(canonical, MIDDLE)).toEqual([{ base: canonical[1], disputed: canonical[2] }]);
		expect(getDisputeCandidates(canonical, LOW)).toEqual([]);
	});
});

const range = (length: number): number[] => Array.from({ length }, (_, index) => index);

const didKey = (id: number | string): t.DidKeyString => `did:key:z${id}`;

const createOp = (overrides: Partial<t.Operation> = {}): t.Operation => ({
	type: 'plc_operation',
	prev: null,
	alsoKnownAs: ['at://alice.test'],
	rotationKeys: [DID_KEY],
	verificationMethods: { atproto: DID_KEY },
	services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
	sig: '',
	...overrides,
});

const services = (count: number) => {
	return Object.fromEntries(
		range(count).map((id) => [`s${id}`, { type: 'T', endpoint: 'https://a.example' }]),
	);
};

const methods = (count: number) => Object.fromEntries(range(count).map((id) => [`m${id}`, DID_KEY]));

describe('validateIncomingOp()', () => {
	it.each<[name: string, create: (size: number) => Partial<t.Operation>, max: number, message: string]>([
		[
			'handles',
			(size) => ({ alsoKnownAs: range(size).map((id) => `at://${id}.test`) }),
			10,
			'too many alsoKnownAs entries',
		],
		['handle length', (size) => ({ alsoKnownAs: ['a'.repeat(size)] }), 258, 'alsoKnownAs entry too long'],
		[
			'rotation keys',
			(size) => ({ rotationKeys: range(size).map(didKey) }),
			10,
			'too many rotationKey entries',
		],
		['services', (size) => ({ services: services(size) }), 10, 'too many service entries'],
		[
			'service id length',
			(size) => ({ services: { ['a'.repeat(size)]: { type: '', endpoint: '' } } }),
			32,
			'service id too long',
		],
		[
			'service type length',
			(size) => ({ services: { a: { type: 'a'.repeat(size), endpoint: '' } } }),
			256,
			'service type too long',
		],
		[
			'service endpoint length',
			(size) => ({ services: { a: { type: '', endpoint: 'a'.repeat(size) } } }),
			512,
			'service endpoint too long',
		],
		[
			'verification methods',
			(size) => ({ verificationMethods: methods(size) }),
			10,
			'too many verification method entries',
		],
		[
			'verification method id length',
			(size) => ({ verificationMethods: { ['a'.repeat(size)]: DID_KEY } }),
			32,
			'verification method id too long',
		],
		[
			'verification method key length',
			(size) => ({ verificationMethods: { a: didKey('a'.repeat(size - 'did:key:z'.length)) } }),
			256,
			'verification method key too long',
		],
	])('limits %s', (_name, create, max, message) => {
		expect(() => validateIncomingOp(createOp(create(max)))).not.toThrow();
		expect(() => validateIncomingOp(createOp(create(max + 1)))).toThrow(message);
	});

	it('limits the encoded size to 4000 bytes', () => {
		// room for the bulk comes from fields without a limit of their own that's as low
		const bulk = Object.fromEntries(range(7).map((id) => [id, { type: '', endpoint: 'a'.repeat(512) }]));

		expect(() => validateIncomingOp(createOp({ services: bulk }))).not.toThrow();
		expect(() => {
			validateIncomingOp(createOp({ services: { ...bulk, 7: { type: '', endpoint: 'a'.repeat(512) } } }));
		}).toThrow('operation too large');

		// applies to tombstones as well
		expect(() => {
			validateIncomingOp({ type: 'plc_tombstone', prev: 'a'.repeat(4000), sig: '' });
		}).toThrow('operation too large');
	});

	it.each<[name: string, overrides: Partial<t.Operation>, message: string]>([
		['no rotation keys', { rotationKeys: [] }, 'missing rotation keys'],
		['repeated rotation keys', { rotationKeys: [DID_KEY, DID_KEY] }, 'duplicate rotation key'],
		[
			'repeated handles',
			{ alsoKnownAs: ['at://alice.test', 'at://alice.test'] },
			'duplicate alsoKnownAs entry',
		],
		[
			'a verification method that is not a did:key',
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately malformed
			{ verificationMethods: { atproto: 'did:web:example.com' as t.DidKeyString } },
			'invalid verification method key',
		],
	])('rejects %s', (_name, overrides, message) => {
		expect(() => validateIncomingOp(createOp(overrides))).toThrow(message);
	});

	it('accepts tombstones, and checks legacy operations in their current form', () => {
		expect(() => validateIncomingOp({ type: 'plc_tombstone', prev: 'a', sig: '' })).not.toThrow();

		const legacy: t.LegacyCreateOperation = {
			type: 'create',
			prev: null,
			handle: 'alice.test',
			service: 'pds.example',
			signingKey: didKey('signing'),
			recoveryKey: didKey('recovery'),
			sig: '',
		};

		expect(() => validateIncomingOp(legacy)).not.toThrow();
		expect(() => validateIncomingOp({ ...legacy, handle: 'a'.repeat(254) })).toThrow(
			'alsoKnownAs entry too long',
		);
	});
});
