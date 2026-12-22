import * as CID from '@atcute/cid';
import { ClientResponseError } from '@atcute/client';
import { SpaceMacError } from '@atcute/space';
import { encodeUtf8 } from '@atcute/uint8array';

import { beforeEach, describe, expect, it } from 'vitest';

import { SPACE, createGate, didDoc, xrpcError } from './_test-util/authority.ts';
import { COLLECTION, type FakeSpace, type FakeWriter, REVS, cidOf, createSpace } from './_test-util/space.ts';
import {
	SpaceBlobCidMismatchError,
	SpaceBlobTooLargeError,
	SpaceDeletedError,
	SpaceHostResolutionError,
	SpaceRepoUnavailableError,
} from './errors.ts';

let space: FakeSpace;
let alice: FakeWriter;

beforeEach(async () => {
	space = await createSpace();
	alice = await space.addWriter('alice');
});

describe('records', () => {
	it('lists records', async () => {
		await expect(space.reader.listRecords(alice.did, { collection: COLLECTION })).resolves.toEqual({
			records: [
				{ collection: COLLECTION, rkey: 'a', cid: cidOf({ text: 'hello' }), value: { text: 'hello' } },
			],
			cursor: undefined,
		});
	});

	it('fetches a record, or null if there is none', async () => {
		await expect(space.reader.getRecord(alice.did, COLLECTION, 'a')).resolves.toEqual({
			uri: `${SPACE}/${alice.did}/${COLLECTION}/a`,
			cid: cidOf({ text: 'hello' }),
			value: { text: 'hello' },
		});
		await expect(space.reader.getRecord(alice.did, COLLECTION, 'missing')).resolves.toBe(null);
	});

	it('proves possession of the credential once per writer', async () => {
		await space.reader.listRecords(alice.did);
		await space.reader.listRecords(alice.did);

		const [first, second] = alice.requests.map((request) => request.headers.get('signature'));
		expect(first).toBeTruthy();
		expect(second).toBe(first);
	});
});

describe('blobs', () => {
	const BYTES = encodeUtf8('hello space blob');
	const BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, BYTES));

	/** responds in chunks, without telling how many bytes there are */
	const streamed = () => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(BYTES.subarray(0, 8));
				controller.enqueue(BYTES.subarray(8));
				controller.close();
			},
		});
		return new Response(body, { headers: { 'content-type': 'text/plain' } });
	};
	const sized = () => {
		return new Response(BYTES, {
			headers: { 'content-type': 'text/plain', 'content-length': String(BYTES.length) },
		});
	};

	it.each([
		['with a known length', sized],
		['of an unknown length', streamed],
	])('fetches blobs %s, up to a limit', async (_name, respond) => {
		alice.blobs.set(BLOB_CID, respond);

		await expect(space.reader.getBlob(alice.did, BLOB_CID, { maxBytes: BYTES.length })).resolves.toEqual({
			bytes: BYTES,
			contentType: 'text/plain',
		});
		await expect(space.reader.getBlob(alice.did, BLOB_CID, { maxBytes: BYTES.length - 1 })).rejects.toThrow(
			SpaceBlobTooLargeError,
		);
	});

	it('rejects blobs which do not match their CID', async () => {
		alice.blobs.set(BLOB_CID, () => new Response('wrong bytes'));

		await expect(space.reader.getBlob(alice.did, BLOB_CID)).rejects.toThrow(SpaceBlobCidMismatchError);
	});

	it('returns null if there is no such blob', async () => {
		await expect(space.reader.getBlob(alice.did, BLOB_CID)).resolves.toBe(null);
	});

	it('rejects invalid CIDs before requesting them', async () => {
		await expect(space.reader.getBlob(alice.did, 'not-a-valid-cid')).rejects.toThrow(TypeError);
		expect(alice.requests).toEqual([]);
	});

	it('lists blobs', async () => {
		alice.blobs.set(BLOB_CID, sized);
		await expect(space.reader.listBlobs(alice.did)).resolves.toEqual({ cids: [BLOB_CID] });
	});
});

describe('MAC verification', () => {
	it('rejects responses with a bad MAC', async () => {
		alice.corruptMac.add('getLatestCommit').add('getRecord');

		await expect(space.reader.getLatestCommit(alice.did)).rejects.toThrow(SpaceMacError);
		await expect(space.reader.getRecord(alice.did, COLLECTION, 'a')).rejects.toThrow(SpaceMacError);
	});

	it.each(['has no key', 'has a previous key'])(
		'looks for the key again when the cached document %s',
		async (when) => {
			const document = alice.document;
			const cached = when === 'has no key' ? didDoc(alice.did, { pds: alice.pds }) : document(false);
			await alice.rotateKem();
			alice.document = (noCache) => (noCache ? document(true) : cached);

			await expect(space.reader.getLatestCommit(alice.did)).resolves.toMatchObject({ rev: REVS[0] });
		},
	);
});

describe('credential retries', () => {
	it('retries a rejected credential with a new one and a fresh key share', async () => {
		alice.intercept = () => (alice.calls.length === 1 ? xrpcError('CredentialRevoked', 401) : undefined);

		await space.reader.getLatestCommit(alice.did);
		expect(space.authority.calls).toHaveLength(2);

		const [before, after] = alice.requests.map(({ headers }) => ({
			authorization: headers.get('authorization'),
			share: headers.get('accept-signature'),
		}));
		expect(after!.authorization).not.toBe(before!.authorization);
		expect(after!.share).not.toBe(before!.share);
	});

	it('refreshes once for concurrent requests, including ones failing late', async () => {
		const refresh = createGate();
		const straggler = createGate();
		const credential = await space.reader.authorize();

		space.authority.intercept = () => refresh.pass();
		alice.intercept = async (_method, request) => {
			if (!request.headers.get('authorization')!.endsWith(credential.token)) {
				return;
			}
			if (alice.requests.indexOf(request) === 2) {
				await straggler.pass();
			}
			return xrpcError('CredentialRevoked', 401);
		};

		const requests = [0, 1, 2].map(() => space.reader.listRecords(alice.did));
		await Promise.all([refresh.entered, straggler.entered]);

		refresh.release();
		await Promise.all(requests.slice(0, 2));
		// fails with the previous credential after the next one was already cached
		straggler.release();
		await requests[2];

		expect(space.authority.calls).toHaveLength(2);
	});

	it('does not retry a credential which is invalid', async () => {
		alice.intercept = () => xrpcError('InvalidCredential');

		await expect(space.reader.listRecords(alice.did)).rejects.toThrow(ClientResponseError);
		expect(alice.requests).toHaveLength(1);
		expect(space.authority.calls).toHaveLength(1);
	});
});

describe('unavailable writers', () => {
	it.each([
		['RepoNotFound', 'not_found'],
		['SpaceNotFound', 'space_not_found'],
		['RepoTakendown', 'takendown'],
		['RepoDeactivated', 'deactivated'],
		['RepoSuspended', 'suspended'],
	])('reports %s', async (error, reason) => {
		alice.intercept = () => xrpcError(error);
		const result = space.reader.listRecords(alice.did);

		await expect(result).rejects.toThrow(SpaceRepoUnavailableError);
		await expect(result).rejects.toMatchObject({ repo: alice.did, reason });
	});

	it.each([
		['no PDS', () => didDoc(alice.did), 'no_pds'],
		['an insecure PDS', () => didDoc(alice.did, { pds: 'http://alice.example' }), 'invalid_pds'],
		['no key', () => didDoc(alice.did, { pds: alice.pds }), 'no_kem_key'],
		[
			'an invalid key',
			() => didDoc(alice.did, { pds: alice.pds, keys: { atproto_kem: 'invalid' } }),
			'invalid_kem_key',
		],
	])('reports a DID document with %s', async (_name, document, reason) => {
		alice.document = document;
		const result = space.reader.getLatestCommit(alice.did);

		await expect(result).rejects.toThrow(SpaceHostResolutionError);
		await expect(result).rejects.toMatchObject({ reason });
		expect(alice.requests).toEqual([]);
	});

	it('only believes a writer saying the space was deleted if its authority agrees', async () => {
		await space.reader.authorize();
		alice.intercept = () => xrpcError('SpaceDeleted');

		await expect(space.reader.listRecords(alice.did)).rejects.toThrow(ClientResponseError);

		space.authority.intercept = () => xrpcError('SpaceDeleted');
		await expect(space.reader.listRecords(alice.did)).rejects.toThrow(SpaceDeletedError);
	});
});

/** makes the cached document point to a previous PDS, which responds with an error */
const migrate = (error: string, refresh: () => ReturnType<FakeWriter['document']>) => {
	const cached = didDoc(alice.did, {
		pds: 'https://old.example',
		keys: { atproto_kem: alice.document(false).verificationMethod![0]!.publicKeyMultibase! },
	});
	alice.document = (noCache) => (noCache ? refresh() : cached);
	alice.intercept = (_method, request) => {
		return new URL(request.url).origin === 'https://old.example' ? xrpcError(error) : undefined;
	};
};

describe('migrated writers', () => {
	it.each(['RepoNotFound', 'RepoDeactivated'])('are followed after %s', async (error) => {
		const current = alice.document(false);
		migrate(error, () => current);

		await expect(space.reader.getLatestCommit(alice.did)).resolves.toMatchObject({ rev: REVS[0] });
		expect(alice.requests.map((request) => new URL(request.url).origin)).toEqual([
			'https://old.example',
			alice.pds,
		]);
		expect(space.authority.calls).toHaveLength(1);
	});

	it.each([
		// a repository which only seems to be missing must not be taken as empty
		['RepoNotFound', 'PLC directory unavailable'],
		['RepoDeactivated', 'deactivated'],
	])('are not looked for past a failing resolver after %s', async (error, message) => {
		migrate(error, () => {
			throw new Error('PLC directory unavailable');
		});

		await expect(space.reader.syncRepo(alice.did)).rejects.toThrow(message);
	});
});
