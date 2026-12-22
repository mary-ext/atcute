import type { DidDocument } from '@atcute/identity';
import { ImproperContentTypeError } from '@atcute/util-fetch';

import { describe, expect, it } from 'vitest';

import { getAuditLog } from './_test-util/audit-logs.ts';
import { PlcClient, PlcClientError, type PlcRequestOptions } from './client.ts';
import type * as t from './types.ts';

const SERVICE_URL = 'https://plc.example';

const AUDIT_LOG = getAuditLog('log_tombstone');
const DID = AUDIT_LOG[0].did;

const DOCUMENT: DidDocument = {
	'@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/multikey/v1'],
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

const STATE: t.PlcState = {
	did: DID,
	rotationKeys: ['did:key:zQ3shhCGUqDKjStzuDxPkTxN6ujddP4RkEKJJouJGRRkaLGbg'],
	verificationMethods: { atproto: 'did:key:zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF' },
	alsoKnownAs: ['at://mary.my.id'],
	services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
};

const createClient = (respond: () => Response) => {
	const requests: Request[] = [];

	const client = new PlcClient({
		serviceUrl: SERVICE_URL,
		async fetch(input, init) {
			const request = new Request(input, init);
			requests.push(request);

			request.signal.throwIfAborted();
			return respond();
		},
	});

	return { client, requests };
};

const LAST_OPERATION = AUDIT_LOG.at(-1)!.operation;

const READS: [
	method: string,
	run: (client: PlcClient, options?: PlcRequestOptions) => Promise<unknown>,
	path: string,
	body: unknown,
][] = [
	['getDocument', (client, options) => client.getDocument(DID, options), '', DOCUMENT],
	['getState', (client, options) => client.getState(DID, options), '/data', STATE],
	[
		'getOperationLog',
		(client, options) => client.getOperationLog(DID, options),
		'/log',
		AUDIT_LOG.map((entry) => entry.operation),
	],
	['getAuditLog', (client, options) => client.getAuditLog(DID, options), '/log/audit', AUDIT_LOG],
	[
		'getLastOperation',
		(client, options) => client.getLastOperation(DID, options),
		'/log/last',
		LAST_OPERATION,
	],
];

describe('PlcClient', () => {
	describe.each(READS)('%s()', (_method, run, path, body) => {
		it('fetches and validates the response', async () => {
			const { client, requests } = createClient(() => Response.json(body));

			expect(await run(client)).toEqual(body);
			expect(requests).toHaveLength(1);
			expect(requests[0]).toMatchObject({
				method: 'GET',
				url: `${SERVICE_URL}/${encodeURIComponent(DID)}${path}`,
			});
		});

		it('rejects a malformed response', async () => {
			const { client } = createClient(() => Response.json({ hello: 'world' }));

			await expect(run(client)).rejects.toThrow();
		});

		it('throws on error responses', async () => {
			const { client } = createClient(() => Response.json({ message: 'DID not found' }, { status: 404 }));

			await expect(run(client)).rejects.toMatchObject({
				name: 'PlcClientError',
				status: 404,
				message: 'DID not found',
				body: { message: 'DID not found' },
			});
		});

		it('passes the signal along', async () => {
			const { client } = createClient(() => Response.json(body));
			const reason = new Error('cancelled');

			await expect(run(client, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
		});
	});

	describe('getDocument()', () => {
		it('asks for did document media types', async () => {
			const { client, requests } = createClient(() => Response.json(DOCUMENT));
			await client.getDocument(DID);

			expect(requests[0]!.headers.get('accept')).toBe(
				'application/did+ld+json,application/did+json,application/json',
			);
		});

		it.each([
			'application/did+json',
			'application/did+ld+json',
			// media types are case-insensitive and may carry parameters
			'Application/DID+JSON; charset=utf-8',
		])('accepts %s', async (contentType) => {
			const { client } = createClient(() => {
				return Response.json(DOCUMENT, { headers: { 'content-type': contentType } });
			});

			expect(await client.getDocument(DID)).toEqual(DOCUMENT);
		});

		it.each(['application/problem+json', 'text/html'])('rejects %s', async (contentType) => {
			const { client } = createClient(() => {
				return Response.json(DOCUMENT, { headers: { 'content-type': contentType } });
			});

			await expect(client.getDocument(DID)).rejects.toThrow(ImproperContentTypeError);
		});
	});

	describe('submitOperation()', () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the last operation is a tombstone
		const operation = LAST_OPERATION as t.Tombstone;

		it('posts the operation', async () => {
			const { client, requests } = createClient(() => new Response('OK'));
			await client.submitOperation(DID, operation);

			const request = requests[0]!;
			expect(request).toMatchObject({ method: 'POST', url: `${SERVICE_URL}/${encodeURIComponent(DID)}` });
			expect(request.headers.get('content-type')).toBe('application/json');
			expect(await request.json()).toEqual(operation);
		});

		it('throws on error responses', async () => {
			const { client } = createClient(() => Response.json({ message: 'invalid operation' }, { status: 400 }));

			await expect(client.submitOperation(DID, operation)).rejects.toMatchObject({
				name: 'PlcClientError',
				status: 400,
				message: 'invalid operation',
			});
		});
	});

	describe('ping()', () => {
		it('requests the health endpoint', async () => {
			const { client, requests } = createClient(() => Response.json({ version: '1' }));

			expect(await client.ping()).toBe(true);
			expect(requests[0]!.url).toBe(`${SERVICE_URL}/_health`);
		});

		it('returns false when the server is unhealthy or unreachable', async () => {
			const unhealthy = createClient(() => new Response(null, { status: 503 }));
			const unreachable = createClient(() => {
				throw new TypeError('network error');
			});

			expect(await unhealthy.client.ping()).toBe(false);
			expect(await unreachable.client.ping()).toBe(false);
		});
	});
});

describe('PlcClientError.fromResponse()', () => {
	it.each([
		['is not JSON', 'internal error'],
		['has no message', '{"error":"oops"}'],
		['has a non-string message', '{"message":123}'],
	])('falls back to the status when the body %s', async (_name, body) => {
		const error = await PlcClientError.fromResponse(new Response(body, { status: 500 }));

		expect(error).toMatchObject({ status: 500, body: null, message: 'got http 500' });
	});

	it('stops reading oversized bodies', async () => {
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

		expect(error).toMatchObject({ status: 500, body: null });
		expect(pulls).toBeLessThan(20);
	});
});
