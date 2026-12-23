import type { DidDocument } from '@atcute/identity';
import { ImproperContentTypeError, ImproperResponseError } from '@atcute/util-fetch';

import * as v from 'valibot';
import { assert, describe, expect, it } from 'vitest';

import { getAuditLog } from './_test-util/audit-logs.ts';
import { OTHER_DID } from './_test-util/identity.ts';
import { PlcClient, PlcClientError, PlcConflictError, type PlcRequestOptions } from './client.ts';
import { InvalidResponseError } from './errors.ts';
import { getOperationCid } from './operations.ts';
import type * as t from './types.ts';

const SERVICE_URL = 'https://plc.example';

const AUDIT_LOG = getAuditLog('log_tombstone');
const DID = AUDIT_LOG[0]!.did;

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

const DATA: t.DocumentData = {
	did: DID,
	rotationKeys: ['did:key:zQ3shhCGUqDKjStzuDxPkTxN6ujddP4RkEKJJouJGRRkaLGbg'],
	verificationMethods: { atproto: 'did:key:zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF' },
	alsoKnownAs: ['at://mary.my.id'],
	services: { atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example' } },
};

const createClient = (respond: () => Response, headers?: HeadersInit) => {
	const requests: Request[] = [];

	const client = new PlcClient({
		serviceUrl: SERVICE_URL,
		headers,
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
assert(LAST_OPERATION.type === 'plc_tombstone');

const ENTRIES: t.SequencedEntry[] = AUDIT_LOG.map(({ nullified: _nullified, ...entry }, idx) => ({
	type: 'sequenced_op',
	seq: idx + 1,
	...entry,
}));

const toLines = (entries: t.SequencedEntry[]): string => {
	return entries.map((entry) => JSON.stringify(entry)).join('\n');
};

const submitIfMatch = async (operation: t.OperationOrTombstone, ifMatch?: string) => {
	const { client, requests } = createClient(() => new Response('OK'));
	await client.submitOperation(DID, operation, { ifMatch });

	return requests[0]!.headers.get('if-match');
};

const READS: [
	method: string,
	run: (client: PlcClient, options?: PlcRequestOptions) => Promise<unknown>,
	path: string,
	body: unknown,
][] = [
	['getDocument', (client, options) => client.getDocument(DID, options), '', DOCUMENT],
	['getDocumentData', (client, options) => client.getDocumentData(DID, options), '/data', DATA],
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
			expect(requests[0]!.headers.get('accept')).toContain('application/json');
		});

		it('rejects a malformed response', async () => {
			const { client } = createClient(() => Response.json({ hello: 'world' }));

			await expect(run(client)).rejects.toMatchObject({
				name: 'InvalidResponseError',
				cause: expect.any(v.ValiError),
			});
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

			await expect(client.getDocument(DID)).rejects.toMatchObject({
				name: 'InvalidResponseError',
				cause: expect.any(ImproperContentTypeError),
			});
		});
	});

	describe('submitOperation()', () => {
		it('posts the operation', async () => {
			const { client, requests } = createClient(() => new Response('OK'));
			await client.submitOperation(DID, LAST_OPERATION);

			const request = requests[0]!;
			expect(request).toMatchObject({ method: 'POST', url: `${SERVICE_URL}/${encodeURIComponent(DID)}` });
			expect(request.headers.get('content-type')).toBe('application/json');
			expect(await request.json()).toEqual(LAST_OPERATION);
		});

		it('throws on error responses', async () => {
			const { client } = createClient(() => Response.json({ message: 'invalid operation' }, { status: 400 }));

			await expect(client.submitOperation(DID, LAST_OPERATION)).rejects.toMatchObject({
				name: 'PlcClientError',
				status: 400,
				message: 'invalid operation',
			});
		});

		it('expects the operation it follows to be the latest', async () => {
			expect(await submitIfMatch(LAST_OPERATION)).toBe(`"${LAST_OPERATION.prev}"`);
		});

		it('can expect another operation, or any', async () => {
			const cid = getOperationCid(LAST_OPERATION);

			expect(await submitIfMatch(LAST_OPERATION, cid)).toBe(`"${cid}"`);
			expect(await submitIfMatch(LAST_OPERATION, '*')).toBe('*');
		});

		it('leaves it out for genesis operations', async () => {
			const genesis = AUDIT_LOG[0]!.operation;
			assert(genesis.type === 'plc_operation' && genesis.prev === null);

			expect(await submitIfMatch(genesis)).toBe(null);
			expect(await submitIfMatch(genesis, '*')).toBe(null);
		});

		it.each([409, 412])('throws a conflict error on http %i', async (status) => {
			const { client } = createClient(() => Response.json({ message: 'conflict' }, { status }));

			const promise = client.submitOperation(DID, LAST_OPERATION);
			await expect(promise).rejects.toThrow(PlcConflictError);
			await expect(promise).rejects.toMatchObject({ status, message: 'conflict' });
		});
	});

	describe('export()', () => {
		it('fetches a page of entries', async () => {
			const { client, requests } = createClient(() => {
				return new Response(toLines(ENTRIES), { headers: { 'content-type': 'application/jsonlines' } });
			});

			expect(await client.export({ after: 0, count: 10 })).toEqual(ENTRIES);
			expect(requests[0]!.url).toBe(`${SERVICE_URL}/export?after=0&count=10`);
		});

		it('returns nothing once caught up', async () => {
			const { client, requests } = createClient(() => {
				return new Response('', { headers: { 'content-type': 'application/jsonlines' } });
			});

			expect(await client.export({ after: 5 })).toEqual([]);
			expect(requests[0]!.url).toBe(`${SERVICE_URL}/export?after=5`);
		});

		it.each<[name: string, body: string, contentType: string, cause: unknown]>([
			[
				'a cut off line',
				toLines(ENTRIES).slice(0, -5),
				'application/jsonlines',
				expect.any(ImproperResponseError),
			],
			['a malformed entry', '{"type":"sequenced_op"}', 'application/jsonlines', expect.any(v.ValiError)],
			['another media type', '<html></html>', 'text/html', expect.any(ImproperContentTypeError)],
		])('rejects %s', async (_name, body, contentType, cause) => {
			const { client } = createClient(() => {
				return new Response(body, { headers: { 'content-type': contentType } });
			});

			await expect(client.export({ after: 0 })).rejects.toMatchObject({
				name: 'InvalidResponseError',
				cause,
			});
		});
	});

	describe('health()', () => {
		it('returns the status', async () => {
			const { client, requests } = createClient(() => Response.json({ version: '1' }));

			expect(await client.health()).toEqual({ version: '1' });
			expect(requests[0]!.url).toBe(`${SERVICE_URL}/_health`);
		});

		it('throws when the server is unhealthy', async () => {
			const { client } = createClient(() => new Response(null, { status: 503 }));

			await expect(client.health()).rejects.toMatchObject({ name: 'PlcClientError', status: 503 });
		});
	});

	it.each<[method: string, run: (client: PlcClient, options: PlcRequestOptions) => Promise<unknown>]>([
		...READS.map(([method, run]): [typeof method, typeof run] => [method, run]),
		['submitOperation', (client, options) => client.submitOperation(DID, LAST_OPERATION, options)],
		['export', (client, options) => client.export({ after: 0, ...options })],
		['health', (client, options) => client.health(options)],
	])('%s() passes request options along', async (_method, run) => {
		const { client, requests } = createClient(() => new Response());
		const reason = new Error('cancelled');

		await expect(
			run(client, { signal: AbortSignal.abort(reason), headers: { 'x-request': 'a' } }),
		).rejects.toBe(reason);
		expect(requests[0]!.headers.get('x-request')).toBe('a');
	});

	it.each<
		[method: string, run: (client: PlcClient) => Promise<unknown[]>, contentType: string, body: string]
	>([
		[
			'getOperationLog',
			(client) => client.getOperationLog(DID),
			'application/json',
			JSON.stringify(Array.from({ length: 200 }, () => AUDIT_LOG[0]!.operation)),
		],
		[
			'getAuditLog',
			(client) => client.getAuditLog(DID),
			'application/json',
			JSON.stringify(Array.from({ length: 200 }, () => AUDIT_LOG[0]!)),
		],
		[
			'export',
			(client) => client.export({ after: 0 }),
			'application/jsonlines',
			toLines(Array.from({ length: 200 }, () => ENTRIES[0]!)),
		],
	])('%s() reads responses larger than 64 KiB', async (_method, run, contentType, body) => {
		const { client } = createClient(() => {
			return new Response(body, { headers: { 'content-type': contentType } });
		});

		expect(body.length).toBeGreaterThan(64 * 1024);
		expect(await run(client)).toHaveLength(200);
	});

	it.each([
		['getDocument', (client: PlcClient) => client.getDocument(DID), { ...DOCUMENT, id: OTHER_DID }],
		['getDocumentData', (client: PlcClient) => client.getDocumentData(DID), { ...DATA, did: OTHER_DID }],
	])('%s() rejects a response for another DID', async (_method, run, body) => {
		const { client } = createClient(() => Response.json(body));

		await expect(run(client)).rejects.toThrow(InvalidResponseError);
	});

	it('merges headers, without letting them replace its own', async () => {
		const { client, requests } = createClient(() => new Response('OK'), {
			'user-agent': 'client',
			'x-client': 'client',
			'content-type': 'text/plain',
		});

		await client.submitOperation(DID, LAST_OPERATION, { headers: { 'x-client': 'request' } });

		const headers = requests[0]!.headers;
		expect(headers.get('user-agent')).toBe('client');
		expect(headers.get('x-client')).toBe('request');
		expect(headers.get('content-type')).toBe('application/json');
	});

	describe('errors', () => {
		it('leaves errors while reading the response as they are', async () => {
			const reason = new Error('connection lost');
			const { client } = createClient(() => {
				const body = new ReadableStream({ pull: (controller) => controller.error(reason) });
				return new Response(body, { headers: { 'content-type': 'application/json' } });
			});

			await expect(client.getAuditLog(DID)).rejects.toBe(reason);
		});

		it.each([
			['is not JSON', 'internal error'],
			['has no message', '{"error":"oops"}'],
			['has a non-string message', '{"message":123}'],
		])('falls back to the status when the body %s', async (_name, body) => {
			const { client } = createClient(() => new Response(body, { status: 500 }));

			await expect(client.getAuditLog(DID)).rejects.toMatchObject({
				status: 500,
				body: null,
				message: 'got http 500',
			});
		});

		it('exposes headers', async () => {
			const { client } = createClient(() => {
				return new Response(null, { status: 429, headers: { 'retry-after': '30' } });
			});

			const error = await client.getAuditLog(DID).catch((err: unknown) => err);

			assert(error instanceof PlcClientError);
			expect(error.headers.get('retry-after')).toBe('30');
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

			const { client } = createClient(() => new Response(body, { status: 500 }));

			await expect(client.getAuditLog(DID)).rejects.toMatchObject({ status: 500, body: null });
			expect(pulls).toBeLessThan(20);
		});
	});
});
