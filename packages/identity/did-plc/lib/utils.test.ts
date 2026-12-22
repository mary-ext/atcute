import { Secp256k1PrivateKeyExportable } from '@atcute/crypto';

import { describe, expect, it } from 'vitest';

import { getAuditLog } from './_test-util/audit-logs.ts';
import type * as t from './types.ts';
import {
	deriveDidFromGenesisOp,
	isSignedOperationValid,
	normalizeOp,
	signOperation,
	signTombstone,
} from './utils.ts';

describe('deriveDidFromGenesisOp()', () => {
	it.each(['log_bskyapp', 'log_legacy_dholms'])('derives the known DID of %s', async (name) => {
		const [genesis] = getAuditLog(name);

		expect(await deriveDidFromGenesisOp(genesis.operation)).toBe(genesis.did);
	});
});

describe('signing', () => {
	it('produces signatures which only verify against the key and contents they were made with', async () => {
		const key = await Secp256k1PrivateKeyExportable.createKeypair();
		const other = await Secp256k1PrivateKeyExportable.createKeypair();
		const [did, otherDid] = await Promise.all([key.exportPublicKey('did'), other.exportPublicKey('did')]);

		const operation = await signOperation(
			{
				type: 'plc_operation',
				prev: null,
				alsoKnownAs: ['at://alice.test'],
				rotationKeys: [did],
				verificationMethods: { atproto: did },
				services: {},
			},
			key,
		);
		const tombstone = await signTombstone({ type: 'plc_tombstone', prev: 'a' }, key);

		for (const op of [operation, tombstone]) {
			expect(await isSignedOperationValid([otherDid, did], op)).toBe(did);
			expect(await isSignedOperationValid([otherDid], op)).toBe(null);
			expect(await isSignedOperationValid([], op)).toBe(null);
		}

		expect(await isSignedOperationValid([did], { ...operation, alsoKnownAs: ['at://bob.test'] })).toBe(null);
		expect(await isSignedOperationValid([did], { ...tombstone, prev: 'b' })).toBe(null);
	});
});

describe('normalizeOp()', () => {
	const legacy: t.LegacyCreateOperation = {
		type: 'create',
		prev: null,
		handle: 'alice.test',
		service: 'pds.example',
		signingKey: 'did:key:signing',
		recoveryKey: 'did:key:recovery',
		sig: 'signature',
	};

	it('converts legacy operations, ranking the recovery key first', () => {
		expect(normalizeOp(legacy)).toEqual({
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
		expect(normalizeOp({ ...legacy, handle }).alsoKnownAs).toEqual([expected]);
	});

	it.each(['http://localhost:2583', 'https://pds.example'])('keeps the service URL %s', (service) => {
		expect(normalizeOp({ ...legacy, service }).services.atproto_pds!.endpoint).toBe(service);
	});

	it('leaves current operations as they are', () => {
		const operation = normalizeOp(legacy);

		expect(normalizeOp(operation)).toBe(operation);
	});
});
