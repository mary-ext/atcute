import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';

import { assert, describe, expect, it } from 'vitest';

import { VALID_LOGS, getAuditLog } from './_test-util/audit-logs.ts';
import {
	buildGenesisOperation,
	buildTombstoneOperation,
	buildUpdateOperation,
	deriveDid,
	extractOperationData,
	getOperationCid,
	normalizeOperation,
	replaceHandle,
	signOperation,
	verifyOperationSignature,
} from './operations.ts';
import type * as t from './types.ts';

const LEGACY: t.LegacyCreateOperation = {
	type: 'create',
	prev: null,
	handle: 'alice.test',
	service: 'pds.example',
	signingKey: 'did:key:signing',
	recoveryKey: 'did:key:recovery',
	sig: 'signature',
};

const DATA: t.OperationData = {
	rotationKeys: ['did:key:high', 'did:key:low'],
	verificationMethods: { atproto: 'did:key:signing', atproto_kem: 'did:key:kem' },
	alsoKnownAs: ['at://alice.test', 'https://alice.example'],
	services: {
		atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' },
		other: { type: 'Other', endpoint: 'https://other.example' },
	},
};

const BASE: t.Operation = { type: 'plc_operation', prev: null, ...DATA, sig: 'signature' };

describe('getOperationCid()', () => {
	it.each(VALID_LOGS)('computes the CIDs in %s', (name) => {
		for (const { operation, cid } of getAuditLog(name)) {
			expect(getOperationCid(operation)).toBe(cid);
		}
	});
});

describe('deriveDid()', () => {
	it.each(['log_bskyapp', 'log_legacy_dholms'])('derives the known DID of %s', (name) => {
		const { operation, did } = getAuditLog(name)[0]!;

		assert(operation.type !== 'plc_tombstone');
		expect(deriveDid(operation)).toBe(did);
	});

	it('rejects operations other than genesis', () => {
		expect(() => deriveDid({ ...BASE, prev: 'a' })).toThrow(TypeError);
	});
});

describe('normalizeOperation()', () => {
	it('converts legacy operations, ranking the recovery key first', () => {
		expect(normalizeOperation(LEGACY)).toEqual({
			type: 'plc_operation',
			prev: null,
			alsoKnownAs: ['at://alice.test'],
			rotationKeys: ['did:key:recovery', 'did:key:signing'],
			verificationMethods: { atproto: 'did:key:signing' },
			services: {
				atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' },
			},
			sig: 'signature',
		});
	});

	it.each([
		['at://alice.test', 'at://alice.test'],
		['https://alice.test', 'at://alice.test'],
		['http://alice.test', 'at://alice.test'],
	])('converts the handle %s to %s', (handle, expected) => {
		expect(normalizeOperation({ ...LEGACY, handle }).alsoKnownAs).toEqual([expected]);
	});

	it.each(['http://localhost:2583', 'https://pds.example'])('keeps the service URL %s', (service) => {
		expect(normalizeOperation({ ...LEGACY, service }).services.atproto_pds!.endpoint).toBe(service);
	});

	it('leaves current operations as they are', () => {
		expect(normalizeOperation(BASE)).toBe(BASE);
	});
});

describe('extractOperationData()', () => {
	it('returns a copy of only the identity fields', () => {
		const base = structuredClone(BASE);
		const data = extractOperationData(base);

		expect(data).toEqual(DATA);

		data.rotationKeys.push('did:key:new');
		data.verificationMethods.atproto = 'did:key:new';
		data.alsoKnownAs.pop();
		data.services.atproto_pds!.endpoint = 'https://new.example';

		expect(base).toEqual(BASE);
	});
});

describe('building', () => {
	it('builds genesis operations', () => {
		// a full operation is assignable to its data
		const op: t.Operation = { ...BASE, prev: 'a' };

		expect(buildGenesisOperation(op)).toEqual({
			type: 'plc_operation',
			prev: null,
			...DATA,
		});
	});

	it('carries over fields left out of an update', () => {
		const rotationKeys: t.DidKeyString[] = ['did:key:new'];

		expect(buildUpdateOperation(BASE, () => ({ rotationKeys }))).toEqual({
			type: 'plc_operation',
			prev: getOperationCid(BASE),
			...DATA,
			rotationKeys,
		});
	});

	it('replaces fields as a whole, based on the current ones', () => {
		const op = buildUpdateOperation(BASE, ({ services: { other: _other, ...services } }) => ({ services }));

		expect(op.services).toEqual({ atproto_pds: DATA.services.atproto_pds });
	});

	it('ignores anything that is not an identity field', () => {
		const op = buildUpdateOperation(BASE, () => ({ ...BASE, prev: 'a', type: 'create', extra: true }));

		expect(op).toEqual({ type: 'plc_operation', prev: getOperationCid(BASE), ...DATA });
	});

	it('updates legacy operations, following the original', () => {
		const op = buildUpdateOperation(LEGACY, () => ({}));

		expect(op).toEqual({
			type: 'plc_operation',
			prev: getOperationCid(LEGACY),
			...extractOperationData(LEGACY),
		});
		expect(op.prev).not.toBe(getOperationCid(normalizeOperation(LEGACY)));
	});

	it('builds tombstones', () => {
		expect(buildTombstoneOperation(BASE)).toEqual({ type: 'plc_tombstone', prev: getOperationCid(BASE) });
	});
});

describe('replaceHandle()', () => {
	it.each<[name: string, current: string[], expected: string[]]>([
		['adds a missing handle first', ['https://a.example'], ['at://new.test', 'https://a.example']],
		[
			'replaces the handle in place',
			['https://a.example', 'at://old.test'],
			['https://a.example', 'at://new.test'],
		],
		['only replaces the first', ['at://old.test', 'at://b.test'], ['at://new.test', 'at://b.test']],
		['removes copies', ['at://old.test', 'at://new.test'], ['at://new.test']],
		['keeps a handle already in place', ['at://new.test'], ['at://new.test']],
	])('%s', (_name, current, expected) => {
		const copy = [...current];

		expect(replaceHandle(current, 'new.test')).toEqual(expected);
		expect(current).toEqual(copy);
	});

	it('rejects invalid handles', () => {
		expect(() => replaceHandle([], 'at://new.test')).toThrow(TypeError);
	});
});

describe('signing', () => {
	it.each([
		['P-256', P256PrivateKeyExportable],
		['secp256k1', Secp256k1PrivateKeyExportable],
	])('produces %s signatures only valid for their key and contents', async (_name, Key) => {
		const key = await Key.createKeypair();
		const other = await Key.createKeypair();
		const [did, otherDid] = await Promise.all([key.exportPublicKey('did'), other.exportPublicKey('did')]);

		const operation = await signOperation(buildGenesisOperation({ ...DATA, rotationKeys: [did] }), key);
		const tombstone = await signOperation(buildTombstoneOperation(operation), key);

		for (const op of [operation, tombstone]) {
			expect(await verifyOperationSignature([otherDid, did], op)).toBe(did);
			expect(await verifyOperationSignature([otherDid], op)).toBe(null);
			expect(await verifyOperationSignature([], op)).toBe(null);
		}

		expect(await verifyOperationSignature([did], { ...operation, alsoKnownAs: ['at://bob.test'] })).toBe(
			null,
		);
		expect(await verifyOperationSignature([did], { ...tombstone, prev: 'b' })).toBe(null);
	});

	it('leaves out an existing signature', async () => {
		const key = await Secp256k1PrivateKeyExportable.createKeypair();
		const op = await signOperation({ ...BASE, prev: getOperationCid(BASE) }, key);

		expect(await verifyOperationSignature([await key.exportPublicKey('did')], op)).not.toBe(null);
	});

	it('rejects signatures of the wrong length', async () => {
		const der = { sign: async () => new Uint8Array(70) };

		await expect(signOperation(BASE, der)).rejects.toThrow('expected a signature of 64 bytes, got 70');
	});

	it.each(['', '====', 'a\n', 'not base64'])('returns null instead of throwing on %j', async (sig) => {
		const key = 'did:key:zQ3shhCGUqDKjStzuDxPkTxN6ujddP4RkEKJJouJGRRkaLGbg';

		expect(await verifyOperationSignature([key], { ...BASE, sig })).toBe(null);
	});
});
