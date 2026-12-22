import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';

import { FailedResponseError, ImproperContentLengthError, ImproperContentTypeError } from './errors.ts';
import { pipe } from './pipeline.ts';
import {
	isResponseOk,
	parseResponseAsJson,
	readResponseAsBytes,
	readResponseAsText,
	validateJsonWith,
} from './transformers.ts';

const JSON_TYPE = /^application\/json$/;

/** creates a response with its body split into the given chunks */
const createResponse = (chunks: (string | Uint8Array)[], headers?: Record<string, string>) => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
			}

			controller.close();
		},
	});

	return new Response(body, { headers });
};

/** creates a response which never ends, recording whether its body was cancelled */
const createEndlessResponse = (headers?: Record<string, string>) => {
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.enqueue(new Uint8Array(4));
		},
		cancel,
	});

	return { response: new Response(body, { headers }), cancel };
};

describe('isResponseOk', () => {
	it('passes successful responses through', async () => {
		const response = new Response();
		expect(await isResponseOk(response)).toBe(response);
	});

	it('rejects unsuccessful responses', async () => {
		const response = new Response(null, { status: 404 });
		const error = await isResponseOk(response).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(FailedResponseError);
		expect(error).toMatchObject({ status: 404, response });
	});
});

describe.each([
	['readResponseAsBytes', readResponseAsBytes],
	['readResponseAsText', readResponseAsText],
])('%s', (_name, read) => {
	it.each([
		['no', undefined],
		['a matching', { 'content-length': '4' }],
	])('accepts bodies of exactly the limit, with %s content-length', async (_label, headers) => {
		await expect(read(4)(createResponse(['ab', 'cd'], headers))).resolves.toBeDefined();
	});

	it('rejects bodies which turn out larger than the limit', async () => {
		const { response } = createEndlessResponse();

		await expect(read(10)(response)).rejects.toMatchObject({
			name: 'ImproperContentLengthError',
			expectedSize: 10,
			actualSize: 12,
		});
	});

	it('rejects a content-length above the limit without reading the body', async () => {
		const { response, cancel } = createEndlessResponse({ 'content-length': '11' });

		await expect(read(10)(response)).rejects.toMatchObject({ expectedSize: 10, actualSize: 11 });
		expect(cancel).toHaveBeenCalledOnce();
	});

	it.each(['-1', '1.5', '1e1', '0x1', 'abc', '99999999999999999999'])(
		'rejects the malformed content-length %j',
		async (length) => {
			const { response, cancel } = createEndlessResponse({ 'content-length': length });

			const error = await read(10)(response).catch((err: unknown) => err);

			expect(error).toBeInstanceOf(ImproperContentLengthError);
			expect(error).toMatchObject({ actualSize: null });
			expect(cancel).toHaveBeenCalledOnce();
		},
	);
});

describe('readResponseAsBytes', () => {
	it('joins chunks', async () => {
		const response = createResponse([Uint8Array.of(1, 2), Uint8Array.of(3)]);

		expect(await readResponseAsBytes(10)(response)).toEqual({ response, bytes: Uint8Array.of(1, 2, 3) });
	});

	it('reads a missing body as empty', async () => {
		expect((await readResponseAsBytes(10)(new Response(null))).bytes).toEqual(new Uint8Array(0));
	});
});

describe('readResponseAsText', () => {
	it('decodes characters split across chunks', async () => {
		// 水
		const response = createResponse([Uint8Array.of(0xe6), Uint8Array.of(0xb0, 0xb4)]);

		expect(await readResponseAsText(10)(response)).toEqual({ response, text: '水' });
	});

	it('reads a missing body as empty', async () => {
		expect((await readResponseAsText(10)(new Response(null))).text).toBe('');
	});
});

describe('parseResponseAsJson', () => {
	const parse = parseResponseAsJson(JSON_TYPE, 100);

	it.each(['application/json', 'application/json; charset=utf-8', 'Application/JSON'])(
		'accepts the content-type %j',
		async (type) => {
			const response = createResponse(['{"a":', '1}'], { 'content-type': type });

			expect(await parse(response)).toEqual({ response, json: { a: 1 } });
		},
	);

	it.each([
		[undefined, null],
		[{ 'content-type': 'text/html; charset=utf-8' }, 'text/html'],
	])('rejects the headers %j without reading the body', async (headers, contentType) => {
		const { response, cancel } = createEndlessResponse(headers);
		const error = await parse(response).catch((err: unknown) => err);

		expect(error).toBeInstanceOf(ImproperContentTypeError);
		expect(error).toMatchObject({ contentType });
		expect(cancel).toHaveBeenCalledOnce();
	});

	it('rejects malformed json', async () => {
		const response = createResponse(['{'], { 'content-type': 'application/json' });

		await expect(parse(response)).rejects.toMatchObject({
			name: 'ImproperResponseError',
			cause: expect.any(SyntaxError),
		});
	});
});

describe('pipe', () => {
	const fetchCount = pipe(
		isResponseOk,
		parseResponseAsJson(JSON_TYPE, 100),
		validateJsonWith(v.object({ count: v.number() })),
	);

	it('runs each step on the output of the one before it', async () => {
		const response = Response.json({ count: 1, extra: true });

		expect(await fetchCount(response)).toEqual({ response, json: { count: 1 } });
	});

	it('stops at the first failing step', async () => {
		await expect(fetchCount(new Response('oops', { status: 500 }))).rejects.toThrow(FailedResponseError);
		await expect(fetchCount(Response.json({ count: 'one' }))).rejects.toThrow(v.ValiError);
	});
});
