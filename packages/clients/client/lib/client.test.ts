import * as v from '@atcute/lexicons/validations';

import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { Client, ClientResponseError, ClientValidationError, isXRPCErrorPayload, ok } from './client.ts';
import type { FetchHandler } from './fetch-handler.ts';

/** client answering every request with `respond()`, recording each request as it'd go over the wire */
const setup = (
	respond: () => Response = () => Response.json({}),
	options?: { proxy: `did:web:${string}#${string}` },
) => {
	const requests: Request[] = [];
	const handler: FetchHandler = async (pathname, init) => {
		requests.push(new Request(new URL(pathname, 'https://pds.example.com'), init));
		return respond();
	};

	return { client: new Client({ handler, ...options }), requests };
};

const querySchema = v.query('com.example.query', {
	params: v.object({ id: v.constrain(v.string(), [v.stringLength(1, 10)]) }),
	output: { type: 'lex', schema: v.object({ value: v.integer() }) },
});

const procedureSchema = v.procedure('com.example.procedure', {
	params: null,
	input: { type: 'lex', schema: v.object({ text: v.constrain(v.string(), [v.stringLength(1, 100)]) }) },
	output: { type: 'lex', schema: v.object({ success: v.boolean() }) },
});

const blobSchema = v.query('com.example.blob', { params: null, output: { type: 'blob' } });
const emptySchema = v.procedure('com.example.empty', { params: null, input: null, output: null });

describe('requests', () => {
	it('serializes params', async () => {
		const { client, requests } = setup();

		await client.get('com.atproto.repo.listRecords', {
			params: {
				repo: 'did:plc:ia76kvnndjutgedggx2ibrem',
				collection: 'app.bsky.feed.post',
				limit: 30,
				reverse: false,
				cursor: undefined,
			},
		});
		await client.get('com.atproto.sync.getBlocks', {
			as: 'bytes',
			params: { did: 'did:plc:ia76kvnndjutgedggx2ibrem', cids: ['bafyreia', 'bafyreib'] },
		});
		await client.get('com.atproto.server.describeServer');

		expect(requests.map((request) => request.url)).toEqual([
			'https://pds.example.com/xrpc/com.atproto.repo.listRecords?repo=did%3Aplc%3Aia76kvnndjutgedggx2ibrem&collection=app.bsky.feed.post&limit=30&reverse=false',
			'https://pds.example.com/xrpc/com.atproto.sync.getBlocks?did=did%3Aplc%3Aia76kvnndjutgedggx2ibrem&cids=bafyreia&cids=bafyreib',
			'https://pds.example.com/xrpc/com.atproto.server.describeServer',
		]);
	});

	it('sends the proxy header alongside the caller’s headers', async () => {
		const { client, requests } = setup(undefined, { proxy: 'did:web:api.bsky.chat#bsky_chat' });

		await client.get('com.atproto.server.describeServer', { headers: { 'x-custom': '1' } });
		await client.clone({ proxy: null }).get('com.atproto.server.describeServer');

		expect(requests[0]!.method).toBe('GET');
		expect(Object.fromEntries(requests[0]!.headers)).toEqual({
			'atproto-proxy': 'did:web:api.bsky.chat#bsky_chat',
			'x-custom': '1',
		});
		expect(Object.fromEntries(requests[1]!.headers)).toEqual({});
	});

	it('sends plain objects as JSON', async () => {
		const { client, requests } = setup(() => Response.json({ success: true }));

		await client.call(procedureSchema, { input: { text: 'hello' } });

		expect(requests[0]!.method).toBe('POST');
		expect(requests[0]!.headers.get('content-type')).toBe('application/json');
		await expect(requests[0]!.json()).resolves.toEqual({ text: 'hello' });
	});

	it.each([
		['Blob', () => new Blob(['hello'], { type: 'text/plain' }), 'text/plain'],
		['ArrayBuffer', () => new TextEncoder().encode('hello').buffer, null],
		['view', () => new TextEncoder().encode('hello'), null],
		['stream', () => new Blob(['hello']).stream(), null],
	])('sends a %s as is', async (_name, createInput, contentType) => {
		const { client, requests } = setup();

		await client.post('com.atproto.repo.uploadBlob', { input: createInput() });

		await expect(requests[0]!.text()).resolves.toBe('hello');
		expect(requests[0]!.headers.get('content-type')).toBe(contentType);
	});

	it('lets the caller override the headers it sets', async () => {
		const { client, requests } = setup(undefined, { proxy: 'did:web:api.bsky.chat#bsky_chat' });
		const headers = {
			'atproto-proxy': 'did:web:other.example.com#other',
			'content-type': 'application/json; charset=utf-8',
		};

		await client.post('com.atproto.server.createSession', {
			input: { identifier: 'alice', password: 'hunter2' },
			headers,
		});

		expect(Object.fromEntries(requests[0]!.headers)).toEqual(headers);
	});
});

describe('responses', () => {
	it('returns the body in the requested format', async () => {
		const { client } = setup(() => Response.json({ value: 42 }));
		const params = { id: 'test' };

		const json = await ok(client.call(querySchema, { params }));
		expectTypeOf(json).toEqualTypeOf<{ value: number }>();
		expect(json).toEqual({ value: 42 });

		const blob = await ok(client.call(querySchema, { params, as: 'blob' }));
		expectTypeOf(blob).toEqualTypeOf<Blob>();
		expect(await blob.text()).toBe('{"value":42}');

		const bytes = await ok(client.call(querySchema, { params, as: 'bytes' }));
		expectTypeOf(bytes).toEqualTypeOf<Uint8Array>();
		expect(new TextDecoder().decode(bytes)).toBe('{"value":42}');

		const stream = await ok(client.call(querySchema, { params, as: 'stream' }));
		expectTypeOf(stream).toEqualTypeOf<ReadableStream<Uint8Array>>();
		expect(await new Response(stream).text()).toBe('{"value":42}');

		const nothing = await ok(client.call(querySchema, { params, as: null }));
		expectTypeOf(nothing).toEqualTypeOf<null>();
		expect(nothing).toBe(null);
	});

	it('returns no data for endpoints without output', async () => {
		const { client } = setup(() => new Response('ignored'));

		const data = await ok(client.call(emptySchema));
		expectTypeOf(data).toEqualTypeOf<null>();
		expect(data).toBe(null);
	});

	it('requires a format for endpoints returning blobs', async () => {
		const { client, requests } = setup(() => new Response('hello'));

		// @ts-expect-error `as` is required for blob output
		await expect(client.call(blobSchema)).rejects.toThrow(TypeError);
		expect(requests).toEqual([]);

		await expect(ok(client.call(blobSchema, { as: 'bytes' }))).resolves.toHaveLength(5);
	});

	it.each([
		['text/html', 'text/html'],
		['a missing content type', undefined],
	])('refuses to read %s as JSON', async (_name, type) => {
		const cancel = vi.fn();
		const body = new ReadableStream({ cancel });
		const { client } = setup(() => new Response(body, { headers: type ? { 'content-type': type } : {} }));

		await expect(client.get('com.atproto.server.describeServer')).rejects.toThrow(TypeError);
		// an unread body would hold on to the connection
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it('returns the error payload of a failed request', async () => {
		const payload = { error: 'InvalidRequest', message: 'no such repo' };
		const { client } = setup(() => Response.json(payload, { status: 400, headers: { 'x-id': '1' } }));

		const response = await client.call(querySchema, { params: { id: 'test' } });

		expect(response).toMatchObject({ ok: false, status: 400, data: payload });
		expect(response.headers.get('x-id')).toBe('1');
	});

	it.each([
		[
			'malformed JSON',
			() => new Response('{', { status: 502, headers: { 'content-type': 'application/json' } }),
		],
		['JSON that is not an error', () => Response.json({ message: 'oops' }, { status: 502 })],
		['another content type', () => new Response('<html>', { status: 502 })],
		['no body', () => new Response(null, { status: 502 })],
	])('falls back to a generic error for %s', async (_name, respond) => {
		const { client } = setup(respond);

		await expect(client.get('com.atproto.server.describeServer')).resolves.toMatchObject({
			ok: false,
			status: 502,
			data: { error: 'UnknownXRPCError', message: 'Request failed with status code 502' },
		});
	});
});

describe('call()', () => {
	it('accepts a namespace', async () => {
		const { client, requests } = setup(() => Response.json({ value: 42 }));

		const response = await client.call({ mainSchema: querySchema }, { params: { id: 'test' } });

		expect(response).toMatchObject({ ok: true, status: 200, data: { value: 42 } });
		expect(requests[0]!.url).toBe('https://pds.example.com/xrpc/com.example.query?id=test');
	});

	it('validates params and input before sending anything', async () => {
		const { client, requests } = setup();

		const badParams = client.call(querySchema, { params: { id: '' } });
		await expect(badParams).rejects.toThrow(ClientValidationError);
		await expect(badParams).rejects.toMatchObject({ target: 'params' });

		const badInput = client.call(procedureSchema, { input: { text: '' } });
		await expect(badInput).rejects.toThrow(ClientValidationError);
		await expect(badInput).rejects.toMatchObject({ target: 'input' });

		expect(requests).toEqual([]);
	});

	it('validates output', async () => {
		const { client } = setup(() => Response.json({ value: 'not a number' }));

		const badOutput = client.call(querySchema, { params: { id: 'test' } });
		await expect(badOutput).rejects.toThrow(ClientValidationError);
		await expect(badOutput).rejects.toMatchObject({ target: 'output' });
	});
});

describe('ok()', () => {
	const success = { ok: true as const, status: 200, headers: new Headers(), data: { value: 1 } };
	const failure = {
		ok: false as const,
		status: 429,
		headers: new Headers({ 'retry-after': '1' }),
		data: { error: 'RateLimitExceeded', message: 'slow down' },
	};

	it('unwraps successful responses', async () => {
		expect(ok(success)).toEqual({ value: 1 });
		await expect(ok(Promise.resolve(success))).resolves.toEqual({ value: 1 });
	});

	it('throws failed responses', async () => {
		expect(() => ok(failure)).toThrow(ClientResponseError);
		await expect(ok(Promise.resolve(failure))).rejects.toMatchObject({
			message: 'RateLimitExceeded > slow down',
			error: 'RateLimitExceeded',
			description: 'slow down',
			status: 429,
			headers: failure.headers,
		});
	});
});

describe('isXRPCErrorPayload()', () => {
	it.each([
		[{ error: 'Oops' }, true],
		[{ error: 'Oops', message: 'details' }, true],
		[{ error: 'Oops', message: 1 }, false],
		[{ error: 1 }, false],
		[{ message: 'details' }, false],
		[null, false],
		['Oops', false],
	])('%j -> %s', (input, expected) => {
		expect(isXRPCErrorPayload(input)).toBe(expected);
	});
});
