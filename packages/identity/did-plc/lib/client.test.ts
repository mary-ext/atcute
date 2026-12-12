import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import { isPlcDid } from '@atcute/identity';
import { ImproperContentTypeError } from '@atcute/util-fetch';

import * as v from 'valibot';
import { beforeAll, describe, expect, it } from 'vitest';

import { PlcClient, PlcClientError } from './client.ts';
import { processIndexedEntry, validateIncomingOp } from './data.ts';
import * as defs from './typedefs.ts';
import type * as t from './types.ts';
import { deriveDidFromGenesisOp, normalizeOp, signOperation, signTombstone } from './utils.ts';

// #region mock PLC server

interface MockPlcRecord {
	canonical: t.IndexedEntryWithSigner[];
	audit: t.IndexedEntry[];
}

const createMockPlc = () => {
	const records = new Map<t.DidPlcString, MockPlcRecord>();

	const getActiveOp = (record: MockPlcRecord): t.Operation | null => {
		const last = record.canonical.at(-1);
		if (!last || last.operation.type === 'plc_tombstone') {
			return null;
		}
		return normalizeOp(last.operation);
	};

	const mockFetch: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

		if (request.method === 'GET' && url.pathname === '/_health') {
			return Response.json({ version: 'mock' });
		}

		const did = segments[0];
		if (!did || !isPlcDid(did)) {
			return Response.json({ message: `invalid DID: ${did ?? ''}` }, { status: 400 });
		}

		if (request.method === 'POST' && segments.length === 1) {
			try {
				const op = v.parse(defs.operationOrTombstone, await request.json());
				validateIncomingOp(op);

				const opBytes = CBOR.encode(op);
				const cid = CID.toString(await CID.create(CID.CODEC_DCBOR, opBytes));
				const entry: t.IndexedEntry = {
					did,
					operation: op,
					cid,
					nullified: false,
					createdAt: new Date().toISOString(),
				};

				const existing = records.get(did) ?? { canonical: [], audit: [] };
				const result = await processIndexedEntry(did, existing.canonical, entry);

				if (result.nullified.length > 0) {
					const nullifiedCids = new Set(result.nullified.map((item) => item.cid));
					for (const item of existing.audit) {
						if (nullifiedCids.has(item.cid)) {
							item.nullified = true;
						}
					}
				}

				existing.canonical = result.ops;
				existing.audit.push(entry);
				records.set(did, existing);

				return new Response('OK', { status: 200 });
			} catch (err) {
				const message = err instanceof Error ? err.message : 'invalid operation';
				return Response.json({ message }, { status: 400 });
			}
		}

		if (request.method !== 'GET') {
			return Response.json({ message: 'method not allowed' }, { status: 405 });
		}

		const record = records.get(did);
		if (!record) {
			return Response.json({ message: `DID not registered: ${did}` }, { status: 404 });
		}

		const lastEntry = record.canonical.at(-1)!;
		const route = segments.slice(1).join('/');
		switch (route) {
			case '': {
				const op = getActiveOp(record);
				if (!op) {
					return Response.json({ message: `DID not available: ${did}` }, { status: 404 });
				}

				return Response.json(
					{
						'@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
						id: did,
						alsoKnownAs: op.alsoKnownAs,
						verificationMethod: Object.entries(op.verificationMethods).map(([id, key]) => ({
							id: `${did}#${id}`,
							type: 'Multikey',
							controller: did,
							publicKeyMultibase: key.slice('did:key:'.length),
						})),
						service: Object.entries(op.services).map(([id, svc]) => ({
							id: `#${id}`,
							type: svc.type,
							serviceEndpoint: svc.endpoint,
						})),
					},
					{ headers: { 'content-type': 'application/did+ld+json', etag: `"${lastEntry.cid}"` } },
				);
			}

			case 'data': {
				const op = getActiveOp(record);
				if (!op) {
					return Response.json({ message: `DID not available: ${did}` }, { status: 404 });
				}

				return Response.json(
					{
						did,
						rotationKeys: op.rotationKeys,
						verificationMethods: op.verificationMethods,
						alsoKnownAs: op.alsoKnownAs,
						services: op.services,
					},
					{ headers: { etag: `"${lastEntry.cid}"` } },
				);
			}

			case 'log': {
				return Response.json(record.canonical.map((entry) => entry.operation));
			}

			case 'log/audit': {
				return Response.json(record.audit);
			}

			case 'log/last': {
				return Response.json(lastEntry.operation, { headers: { etag: `"${lastEntry.cid}"` } });
			}

			default: {
				return Response.json({ message: `not found: ${url.pathname}` }, { status: 404 });
			}
		}
	};

	return {
		serviceUrl: 'https://plc.example',
		fetch: mockFetch,
	};
};

// #endregion

describe('PlcClient', () => {
	let client: PlcClient;

	beforeAll(() => {
		const plc = createMockPlc();
		client = new PlcClient({ serviceUrl: plc.serviceUrl, fetch: plc.fetch });
	});

	it('can ping the server', async () => {
		const result = await client.ping();
		expect(result).toBe(true);
	});

	it('returns false when ping fails', async () => {
		{
			const downClient = new PlcClient({
				serviceUrl: 'https://plc.example',
				fetch: async () => new Response(null, { status: 503 }),
			});
			expect(await downClient.ping()).toBe(false);
		}

		{
			const offlineClient = new PlcClient({
				serviceUrl: 'https://plc.example',
				fetch: async () => {
					throw new TypeError('network error');
				},
			});
			expect(await offlineClient.ping()).toBe(false);
		}
	});

	describe('DID lifecycle', () => {
		let rotationKey: Secp256k1PrivateKeyExportable;
		let signingKey: Secp256k1PrivateKeyExportable;
		let did: t.DidPlcString;

		beforeAll(async () => {
			rotationKey = await Secp256k1PrivateKeyExportable.createKeypair();
			signingKey = await Secp256k1PrivateKeyExportable.createKeypair();
		});

		it('creates a new DID account', async () => {
			const rotationKeyDid = await rotationKey.exportPublicKey('did');
			const signingKeyDid = await signingKey.exportPublicKey('did');

			const unsignedOp: t.UnsignedOperation = {
				type: 'plc_operation',
				prev: null,
				alsoKnownAs: ['at://test.handle'],
				rotationKeys: [rotationKeyDid],
				services: {
					atproto_pds: {
						type: 'AtprotoPersonalDataServer',
						endpoint: 'https://pds.example.com',
					},
				},
				verificationMethods: {
					atproto: signingKeyDid,
				},
			};

			const signedOp = await signOperation(unsignedOp, rotationKey);
			did = await deriveDidFromGenesisOp(signedOp);

			await client.submitOperation(did, signedOp);

			// verify the DID was created by fetching its document
			const document = await client.getDocument(did);
			expect(document.id).toBe(did);
			expect(document.alsoKnownAs).toContain('at://test.handle');
		});

		it('fetches the state of the created DID', async () => {
			const state = await client.getState(did);

			expect(state.did).toBe(did);
			expect(state.alsoKnownAs).toContain('at://test.handle');
			expect(state.services.atproto_pds!.endpoint).toBe('https://pds.example.com');
		});

		it('fetches the operation log', async () => {
			const log = await client.getOperationLog(did);

			expect(log).toHaveLength(1);
			expect(log[0].type).toBe('plc_operation');
		});

		it('fetches the audit log', async () => {
			const log = await client.getAuditLog(did);

			expect(log).toHaveLength(1);
			expect(log[0].did).toBe(did);
			expect(log[0].cid).toBeDefined();
			expect(log[0].createdAt).toBeDefined();
		});

		it('fetches the last operation', async () => {
			const lastOp = await client.getLastOperation(did);

			expect(lastOp.type).toBe('plc_operation');
			expect(lastOp.prev).toBeNull();
		});

		it('updates the DID with a new operation', async () => {
			const rotationKeyDid = await rotationKey.exportPublicKey('did');
			const signingKeyDid = await signingKey.exportPublicKey('did');

			const auditLog = await client.getAuditLog(did);
			const prevCid = auditLog.at(-1)!.cid;

			const unsignedOp: t.UnsignedOperation = {
				type: 'plc_operation',
				prev: prevCid,
				alsoKnownAs: ['at://updated.handle'],
				rotationKeys: [rotationKeyDid],
				services: {
					atproto_pds: {
						type: 'AtprotoPersonalDataServer',
						endpoint: 'https://pds.example.com',
					},
				},
				verificationMethods: {
					atproto: signingKeyDid,
				},
			};

			const signedOp = await signOperation(unsignedOp, rotationKey);
			await client.submitOperation(did, signedOp);

			// verify the update
			const document = await client.getDocument(did);
			expect(document.alsoKnownAs).toContain('at://updated.handle');
		});

		it('tombstones a DID', async () => {
			const auditLog = await client.getAuditLog(did);
			const prevCid = auditLog.at(-1)!.cid;

			const tombstone = await signTombstone({ type: 'plc_tombstone', prev: prevCid }, rotationKey);
			await client.submitOperation(did, tombstone);

			const lastOp = await client.getLastOperation(did);
			expect(lastOp.type).toBe('plc_tombstone');

			await expect(client.getDocument(did)).rejects.toMatchObject({
				status: 404,
				body: { message: `DID not available: ${did}` },
			});
			await expect(client.getState(did)).rejects.toMatchObject({
				status: 404,
				body: { message: `DID not available: ${did}` },
			});
		});
	});

	describe('error handling', () => {
		it('throws PlcClientError on invalid operation', async () => {
			const key = await Secp256k1PrivateKeyExportable.createKeypair();
			const keyDid = await key.exportPublicKey('did');

			const unsignedOp: t.UnsignedOperation = {
				type: 'plc_operation',
				prev: null,
				alsoKnownAs: ['at://test.handle'],
				rotationKeys: [keyDid],
				services: {
					atproto_pds: {
						type: 'AtprotoPersonalDataServer',
						endpoint: 'https://pds.example.com',
					},
				},
				verificationMethods: {
					atproto: keyDid,
				},
			};

			const signedOp = await signOperation(unsignedOp, key);

			// submit to wrong DID to trigger an error
			const wrongDid: t.DidPlcString = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';

			await expect(client.submitOperation(wrongDid, signedOp)).rejects.toThrow(PlcClientError);
		});

		it('includes error message from server', async () => {
			const key = await Secp256k1PrivateKeyExportable.createKeypair();
			const keyDid = await key.exportPublicKey('did');

			const unsignedOp: t.UnsignedOperation = {
				type: 'plc_operation',
				prev: null,
				alsoKnownAs: ['at://test.handle'],
				rotationKeys: [keyDid],
				services: {
					atproto_pds: {
						type: 'AtprotoPersonalDataServer',
						endpoint: 'https://pds.example.com',
					},
				},
				verificationMethods: {
					atproto: keyDid,
				},
			};

			const signedOp = await signOperation(unsignedOp, key);
			const wrongDid: t.DidPlcString = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';

			try {
				await client.submitOperation(wrongDid, signedOp);
				expect.fail('should have thrown');
			} catch (error) {
				if (!(error instanceof PlcClientError)) {
					throw error;
				}

				expect(error.status).toBe(400);
				expect(error.body).toBeDefined();
				expect(error.body?.message).toBeDefined();
			}
		});

		it('throws PlcClientError on unknown DID and non-JSON error responses', async () => {
			const missingDid: t.DidPlcString = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
			await expect(client.getDocument(missingDid)).rejects.toMatchObject({ status: 404 });

			const plainErrorClient = new PlcClient({
				serviceUrl: 'https://plc.example',
				fetch: async () => new Response('internal error', { status: 500 }),
			});

			try {
				await plainErrorClient.getDocument(missingDid);
				expect.fail('should have thrown');
			} catch (error) {
				if (!(error instanceof PlcClientError)) {
					throw error;
				}
				expect(error.status).toBe(500);
				expect(error.body).toBeNull();
				expect(error.message).toBe('got http 500');
			}
		});

		it('stops reading oversized error responses', async () => {
			let pulls = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (++pulls > 100) {
						controller.close();
						return;
					}
					controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
				},
			});

			const error = await PlcClientError.fromResponse(new Response(body, { status: 500 }));

			expect(error.status).toBe(500);
			expect(error.body).toBeNull();
			expect(pulls).toBeLessThan(20);
		});
	});
});

describe('PlcClient document media types', () => {
	const DID: t.DidPlcString = 'did:plc:ia76kvnndjutgedggx2ibrem';

	const EXAMPLE_DOCUMENT = {
		id: DID,
		alsoKnownAs: ['at://mary.my.id'],
		verificationMethod: [
			{
				id: `${DID}#atproto`,
				type: 'Multikey',
				controller: DID,
				publicKeyMultibase: 'zQ3shuqiNQXNGKBBbNvPhcaZy8DjP3BF3yhmSeAjFXQjgPJrG',
			},
		],
		service: [
			{
				id: `${DID}#atproto_pds`,
				type: 'AtprotoPersonalDataServer',
				serviceEndpoint: 'https://porcini.us-east.host.bsky.network',
			},
		],
	};

	const createClient = (contentType: string): PlcClient => {
		return new PlcClient({
			async fetch() {
				return Response.json(EXAMPLE_DOCUMENT, { headers: { 'content-type': contentType } });
			},
		});
	};

	it.each([
		'application/did+json',
		'application/did+ld+json',
		'application/json',
		// media types are case-insensitive and may carry parameters
		'Application/DID+JSON; charset=utf-8',
	])('accepts %s', async (contentType) => {
		const client = createClient(contentType);

		const document = await client.getDocument(DID);
		expect(document.id).toBe(DID);
	});

	it.each(['application/problem+json', 'text/html'])('rejects %s', async (contentType) => {
		const client = createClient(contentType);

		await expect(client.getDocument(DID)).rejects.toThrow(ImproperContentTypeError);
	});

	it('advertises the did document media types', async () => {
		let accept: string | null = null;

		const client = new PlcClient({
			async fetch(input, init) {
				accept = new Request(input, init).headers.get('accept');
				return Response.json(EXAMPLE_DOCUMENT);
			},
		});

		await client.getDocument(DID);
		expect(accept).toBe('application/did+ld+json,application/did+json,application/json');
	});
});
