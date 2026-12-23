import { Secp256k1PrivateKeyExportable } from '@atcute/crypto';

import { assert, describe, expect, it } from 'vitest';

import { createIdentity, toAuditEntry } from './_test-util/identity.ts';
import { PlcClient } from './client.ts';
import {
	buildTombstoneOperation,
	buildUpdateOperation,
	getOperationCid,
	replaceHandle,
	signOperation,
} from './operations.ts';
import type * as t from './types.ts';
import { updateIdentity } from './update-identity.ts';

const FIRST = '2025-07-30T00:00:00.000Z';
const SECOND = '2025-07-30T00:00:01.000Z';

const createDirectory = (log: t.AuditEntry[]) => {
	const reads: Request[] = [];
	const submitted: Request[] = [];

	const client = new PlcClient({
		serviceUrl: 'https://plc.example',
		async fetch(input, init) {
			const request = new Request(input, init);
			if (request.method === 'GET') {
				reads.push(request);
				return Response.json(log);
			}

			submitted.push(request);
			return new Response('OK');
		},
	});

	return { client, reads, submitted };
};

describe('updateIdentity()', () => {
	it('submits the change on top of the current state', async () => {
		const { did, genesis, low } = await createIdentity(([key]) => ({
			verificationMethods: { atproto: key!, atproto_kem: key! },
			alsoKnownAs: ['at://alice.test', 'https://alice.example'],
		}));
		const latest = await signOperation(
			buildUpdateOperation(genesis, () => ({
				services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
			})),
			low,
		);
		const { client, reads, submitted } = createDirectory([
			toAuditEntry(did, genesis, FIRST),
			toAuditEntry(did, latest, SECOND),
		]);

		const { cid, operation } = await updateIdentity(
			client,
			did,
			low,
			({ alsoKnownAs }) => ({ alsoKnownAs: replaceHandle(alsoKnownAs, 'bob.test') }),
			{ headers: { 'x-request': 'a' } },
		);

		expect(operation).toEqual({
			...latest,
			prev: getOperationCid(latest),
			alsoKnownAs: ['at://bob.test', 'https://alice.example'],
			sig: operation.sig,
		});
		expect(cid).toBe(getOperationCid(operation));

		const [read] = reads;
		const [request] = submitted;
		assert(read !== undefined && request !== undefined);

		expect(submitted).toHaveLength(1);
		expect(await request.json()).toEqual(operation);
		expect(request.headers.get('if-match')).toBe(`"${getOperationCid(latest)}"`);

		expect(read.headers.get('x-request')).toBe('a');
		expect(request.headers.get('x-request')).toBe('a');
	});

	it('submits nothing if there is nothing to change', async () => {
		const { did, genesis, low } = await createIdentity();
		const { client, submitted } = createDirectory([toAuditEntry(did, genesis, FIRST)]);

		expect(await updateIdentity(client, did, low, () => null)).toBe(null);
		expect(submitted).toHaveLength(0);
	});

	it('updates identities with more rotation keys than the spec allows', async () => {
		const { did, genesis, low } = await createIdentity((keys) => ({ rotationKeys: [...keys, ...keys] }));
		const { client, submitted } = createDirectory([toAuditEntry(did, genesis, FIRST)]);

		await updateIdentity(client, did, low, () => ({ alsoKnownAs: ['at://alice.test'] }));
		expect(submitted).toHaveLength(1);
	});

	it('refuses to build on state that was not signed for', async () => {
		const { did, genesis, low } = await createIdentity();
		const outsider = await Secp256k1PrivateKeyExportable.createKeypair();
		const outsiderKey = await outsider.exportPublicKey('did');

		const forged = await signOperation(
			buildUpdateOperation(genesis, ({ rotationKeys }) => ({ rotationKeys: [outsiderKey, ...rotationKeys] })),
			outsider,
		);
		const { client, submitted } = createDirectory([
			toAuditEntry(did, genesis, FIRST),
			toAuditEntry(did, forged, SECOND),
		]);

		await expect(updateIdentity(client, did, low, () => ({}))).rejects.toMatchObject({
			name: 'InvalidSignatureError',
			operation: forged,
		});
		expect(submitted).toHaveLength(0);
	});

	it('refuses a signer that is not for a rotation key', async () => {
		const { did, genesis } = await createIdentity();
		const outsider = await Secp256k1PrivateKeyExportable.createKeypair();
		const { client, submitted } = createDirectory([toAuditEntry(did, genesis, FIRST)]);

		await expect(updateIdentity(client, did, outsider, () => ({}))).rejects.toMatchObject({
			name: 'InvalidSignatureError',
		});
		expect(submitted).toHaveLength(0);
	});

	it('refuses updates the directory would not accept', async () => {
		const { did, genesis, low } = await createIdentity();
		const { client, submitted } = createDirectory([toAuditEntry(did, genesis, FIRST)]);

		await expect(updateIdentity(client, did, low, () => ({ rotationKeys: [] }))).rejects.toMatchObject({
			name: 'OperationConstraintError',
		});
		expect(submitted).toHaveLength(0);
	});

	it('refuses to update a tombstoned identity', async () => {
		const { did, genesis, low } = await createIdentity();
		const tombstone = await signOperation(buildTombstoneOperation(genesis), low);
		const { client, submitted } = createDirectory([
			toAuditEntry(did, genesis, FIRST),
			toAuditEntry(did, tombstone, SECOND),
		]);

		await expect(updateIdentity(client, did, low, () => ({}))).rejects.toMatchObject({
			name: 'ImproperOperationError',
			reason: 'did is tombstoned',
		});
		expect(submitted).toHaveLength(0);
	});
});
