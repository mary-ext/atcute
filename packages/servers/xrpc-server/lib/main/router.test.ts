import { decode, decodeFirst } from '@atcute/cbor';
import * as v from '@atcute/lexicons/validations';

import { describe, expect, it, vi } from 'vitest';

import { json } from './response.ts';
import { XRPCRouter, defaultNotFoundHandler } from './router.ts';
import type { WebSocketAdapter, WebSocketConnection } from './types/websocket.ts';
import { InvalidRequestError, XRPCSubscriptionError } from './xrpc-error.ts';

describe('XRPCRouter', () => {
	describe('routing', () => {
		it('handles non-XRPC routes', async () => {
			const mock = vi.fn(defaultNotFoundHandler);
			const router = new XRPCRouter({ handleNotFound: mock });

			const request = new Request('http://example.com/hello', { method: 'GET' });
			const response = await router.fetch(request);

			expect(mock).toHaveBeenCalledWith(request);
			expect(response.status).toBe(404);
		});

		it('handles undefined XRPC routes including Object.prototype property names', async () => {
			const mock = vi.fn(defaultNotFoundHandler);
			const router = new XRPCRouter({ handleNotFound: mock });

			for (const path of [
				'/xrpc/com.example.query',
				'/xrpc/toString',
				'/xrpc/constructor',
				'/xrpc/__proto__',
			]) {
				mock.mockClear();

				const request = new Request(`http://example.com${path}`, { method: 'GET' });
				const response = await router.fetch(request);

				expect(mock).toHaveBeenCalledWith(request);
				expect(response.status).toBe(404);
			}
		});

		it('falls through to handleNotFound when handleHealthCheck is not set', async () => {
			const router = new XRPCRouter();

			const request = new Request('http://example.com/xrpc/_health', { method: 'GET' });
			const response = await router.fetch(request);

			expect(response.status).toBe(404);
		});

		it('invokes handleHealthCheck on /xrpc/_health', async () => {
			const mock = vi.fn(() => Response.json({ status: 'ok', version: '1.0' }));
			const router = new XRPCRouter({ handleHealthCheck: mock });

			const request = new Request('http://example.com/xrpc/_health', { method: 'GET' });
			const response = await router.fetch(request);

			expect(mock).toHaveBeenCalledExactlyOnceWith(request);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: 'ok', version: '1.0' });
		});

		it('runs handleHealthCheck through handleException when it throws', async () => {
			const router = new XRPCRouter({
				handleHealthCheck: () => {
					throw new Error('boom');
				},
			});

			const request = new Request('http://example.com/xrpc/_health', { method: 'GET' });
			const response = await router.fetch(request);

			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({
				error: 'InternalServerError',
				message: 'an exception happened whilst processing this request',
			});
		});

		it('accepts HEAD requests on query routes', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addQuery(querySchema, { handler: mock });

			const request = new Request('https://example.com/xrpc/com.example.query', { method: 'HEAD' });
			const response = await router.fetch(request);

			expect(response.status).toBe(200);
			expect(mock).toHaveBeenCalledOnce();
		});

		it('forbids incorrect HTTP method', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: null,
				output: null,
			});

			const router = new XRPCRouter();
			router.addQuery(querySchema, { handler: vi.fn() });
			router.addProcedure(procedureSchema, { handler: vi.fn() });

			{
				const request = new Request('https://example.com/xrpc/com.example.query', { method: 'POST' });
				const response = await router.fetch(request);

				expect(response.status).toBe(405);
			}

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'GET' });
				const response = await router.fetch(request);

				expect(response.status).toBe(405);
			}
		});
	});

	describe('query', () => {
		it('handles queries with no params', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const router = new XRPCRouter();
			router.addQuery(querySchema, { handler: vi.fn() });

			{
				const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
				const response = await router.fetch(request);

				expect(response.status).toBe(200);
			}

			// permits any unknown parameters
			{
				const request = new Request('https://example.com/xrpc/com.example.query?cursor=123', {
					method: 'GET',
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
			}
		});

		it('handles queries with params', async () => {
			const querySchema = v.query('com.example.query', {
				params: v.object({
					repo: v.didString(),
					limit: v.optional(v.integer(), 50),
					reverse: v.optional(v.boolean()),
				}),
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addQuery(querySchema, { handler: mock });

			{
				const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid params: missing_value at .repo (missing value)',
					'net.kelinci.atcute.issues': [{ code: 'missing_value', path: ['repo'] }],
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.query?repo=did:web:example.com', {
					method: 'GET',
				});
				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request,
					signal: request.signal,
					params: {
						repo: 'did:web:example.com',
						limit: 50,
					},
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.query?repo=did:web:example.com&limit=100&reverse=true',
					{ method: 'GET' },
				);
				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request,
					signal: request.signal,
					params: {
						repo: 'did:web:example.com',
						limit: 100,
						reverse: true,
					},
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.query?repo=did:web:example.com&limit=invalid&reverse=invalid',
					{ method: 'GET' },
				);
				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid params: invalid_type at .limit (expected integer) (+1 other issue(s))',
					'net.kelinci.atcute.issues': [
						{ code: 'invalid_type', expected: 'integer', path: ['limit'] },
						{ code: 'invalid_type', expected: 'boolean', path: ['reverse'] },
					],
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.query?repo=did:web:example.com&limit=100&limit=200',
					{ method: 'GET' },
				);
				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid params: invalid_type at .limit (expected integer)',
					'net.kelinci.atcute.issues': [{ code: 'invalid_type', expected: 'integer', path: ['limit'] }],
				});
			}
		});

		it('handles namespaced queries', async () => {
			const querySchema = v.query('com.example.query', {
				params: v.object({
					repo: v.didString(),
					limit: v.optional(v.integer(), 50),
				}),
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addQuery({ mainSchema: querySchema }, { handler: mock });

			const request = new Request(
				'https://example.com/xrpc/com.example.query?repo=did:web:example.com&limit=10',
				{ method: 'GET' },
			);
			const response = await router.fetch(request);

			expect(response.status).toBe(200);
			expect(mock).toHaveBeenCalledExactlyOnceWith({
				request,
				signal: request.signal,
				params: {
					repo: 'did:web:example.com',
					limit: 10,
				},
			});
		});

		it('handles queries returning json', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: {
					type: 'lex',
					schema: v.object({
						did: v.didString(),
					}),
				},
			});

			const router = new XRPCRouter();
			router.addQuery(querySchema, {
				async handler() {
					return json({ did: 'did:web:example.com' });
				},
			});

			const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
			const response = await router.fetch(request);

			expect(response.status).toBe(200);

			expect(await response.json()).toEqual({
				did: 'did:web:example.com',
			});
		});

		it('handles queries throwing', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const router = new XRPCRouter();

			{
				router.addQuery(querySchema, {
					async handler() {
						throw new InvalidRequestError({ message: 'invalid user' });
					},
				});

				const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
				const response = await router.fetch(request);

				expect(response.status).toBe(400);

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid user',
				});
			}

			{
				router.addQuery(querySchema, {
					async handler() {
						throw Response.json({ hello: 'world' });
					},
				});

				const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
				const response = await router.fetch(request);

				expect(response.status).toBe(200);

				expect(await response.json()).toEqual({
					hello: 'world',
				});
			}

			{
				router.addQuery(querySchema, {
					async handler() {
						throw new Error('whoops');
					},
				});

				const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
				const response = await router.fetch(request);

				expect(response.status).toBe(500);

				expect(await response.json()).toEqual({
					error: 'InternalServerError',
					message: 'an exception happened whilst processing this request',
				});
			}
		});

		it('invokes onError for unexpected handler errors and swallows observer throws', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const onError = vi.fn(() => {
				throw new Error('observer boom');
			});
			const router = new XRPCRouter({ onError });

			router.addQuery(querySchema, {
				async handler() {
					throw new Error('boom');
				},
			});

			const request = new Request('https://example.com/xrpc/com.example.query', { method: 'GET' });
			const response = await router.fetch(request);

			expect(response.status).toBe(500);
			expect(onError).toHaveBeenCalledExactlyOnceWith({
				error: expect.objectContaining({ message: 'boom' }),
				request: expect.any(Request),
			});
		});

		it('does not invoke onError for XRPCError, thrown Response, or aborted requests', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const onError = vi.fn();
			const router = new XRPCRouter({ onError });

			{
				router.addQuery(querySchema, {
					async handler() {
						throw new InvalidRequestError({ message: 'bad input' });
					},
				});

				await router.fetch(new Request('https://example.com/xrpc/com.example.query', { method: 'GET' }));
			}

			{
				router.addQuery(querySchema, {
					async handler() {
						throw new Response('custom', { status: 418 });
					},
				});

				const response = await router.fetch(
					new Request('https://example.com/xrpc/com.example.query', { method: 'GET' }),
				);
				expect(response.status).toBe(418);
			}

			{
				router.addQuery(querySchema, {
					async handler({ signal }) {
						await new Promise((_resolve, reject) => {
							signal.addEventListener('abort', () => reject(signal.reason));
						});
					},
				});

				const controller = new AbortController();
				const request = new Request('https://example.com/xrpc/com.example.query', {
					method: 'GET',
					signal: controller.signal,
				});

				const responsePromise = router.fetch(request);
				controller.abort();
				await responsePromise;
			}

			expect(onError).not.toHaveBeenCalled();
		});

		it('does not invoke exception handler on aborted requests', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const exceptionHandler = vi.fn();
			const router = new XRPCRouter({
				handleException: exceptionHandler,
			});

			router.addQuery(querySchema, {
				async handler({ signal }) {
					await new Promise((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(signal.reason));
					});
				},
			});

			const controller = new AbortController();
			const request = new Request('https://example.com/xrpc/com.example.query', {
				method: 'GET',
				signal: controller.signal,
			});

			const responsePromise = router.fetch(request);
			controller.abort();

			const response = await responsePromise;

			expect(response.status).toBe(499);
			expect(response.body).toBeNull();
			expect(exceptionHandler).not.toHaveBeenCalled();
		});
	});

	describe('procedure', () => {
		it('handles procedures with no params', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: null,
				output: null,
			});

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, { handler: vi.fn() });

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
			}

			// permits any unknown parameters
			{
				const request = new Request('https://example.com/xrpc/com.example.procedure?cursor=123', {
					method: 'POST',
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
			}
		});

		it('handles procedures with params', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: v.object({
					dids: v.constrain(v.array(v.didString()), [v.arrayLength(1)]),
					limit: v.optional(v.integer(), 50),
					reverse: v.optional(v.boolean()),
				}),
				input: null,
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, { handler: mock });

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });
				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid params: missing_value at .dids (missing value)',
					'net.kelinci.atcute.issues': [{ code: 'missing_value', path: ['dids'] }],
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.procedure?dids=did:web:example.com',
					{ method: 'POST' },
				);

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request,
					signal: request.signal,
					params: {
						dids: ['did:web:example.com'],
						limit: 50,
					},
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.procedure?dids=did:web:example.com&limit=100&reverse=true',
					{ method: 'POST' },
				);
				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request,
					signal: request.signal,
					params: {
						dids: ['did:web:example.com'],
						limit: 100,
						reverse: true,
					},
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.procedure?dids=did:web:example.com&limit=invalid&reverse=invalid',
					{ method: 'POST' },
				);
				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid params: invalid_type at .limit (expected integer) (+1 other issue(s))',
					'net.kelinci.atcute.issues': [
						{ code: 'invalid_type', expected: 'integer', path: ['limit'] },
						{ code: 'invalid_type', expected: 'boolean', path: ['reverse'] },
					],
				});
			}

			mock.mockClear();

			{
				const request = new Request(
					'https://example.com/xrpc/com.example.procedure?dids=did:web:example.com&limit=100&limit=200',
					{ method: 'POST' },
				);
				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid params: invalid_type at .limit (expected integer)',
					'net.kelinci.atcute.issues': [{ code: 'invalid_type', expected: 'integer', path: ['limit'] }],
				});
			}
		});

		it('handles procedures receiving but not accepting input', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: null,
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, { handler: mock });

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledOnce();
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					body: Uint8Array.from([1, 2, 3, 4]),
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'request body is provided when none was expected',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					body: JSON.stringify({ hello: 'world' }),
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'request body is provided when none was expected',
				});
			}
		});

		it('handles procedures accepting json input', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: {
					type: 'lex',
					schema: v.object({
						did: v.didString(),
					}),
				},
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, { handler: mock });

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'request body is expected but none was provided',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					body: `{"did":"did:web:example.com"}`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid input content type (expected application/json)',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					body: new TextEncoder().encode(`{"did":"did:web:example.com"}`),
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'missing input content type (expected application/json)',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: `{"did":}`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid request body (failed to parse json)',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: `{"did":"invalid"}`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid input: invalid_string_format at .did (expected a did formatted string)',
					'net.kelinci.atcute.issues': [{ code: 'invalid_string_format', expected: 'did', path: ['did'] }],
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: `{"did":"did:web:example.com"}`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request: request,
					signal: request.signal,
					params: {},
					input: {
						did: 'did:web:example.com',
					},
				});
			}
		});

		it('handles procedures accepting any blob input', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: {
					type: 'blob',
				},
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, { handler: mock });

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'request body is expected but none was provided',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					headers: { 'content-type': 'application/vnd.ipld.car' },
					body: `hello world`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request: request,
					signal: request.signal,
					params: {},
					input: undefined,
				});
			}
		});

		it('handles procedures accepting specific blob input', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: {
					type: 'blob',
					encoding: ['application/vnd.ipld.car'],
				},
				output: null,
			});

			const mock = vi.fn();

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, { handler: mock });

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'request body is expected but none was provided',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					body: `hello world`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid input content type (expected application/vnd.ipld.car)',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					body: new TextEncoder().encode(`hello world`),
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(400);
				expect(mock).not.toHaveBeenCalled();

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'missing input content type (expected application/vnd.ipld.car)',
				});
			}

			mock.mockClear();

			{
				const request = new Request('https://example.com/xrpc/com.example.procedure', {
					method: 'POST',
					headers: { 'content-type': 'application/vnd.ipld.car' },
					body: `hello world`,
				});

				const response = await router.fetch(request);

				expect(response.status).toBe(200);
				expect(mock).toHaveBeenCalledExactlyOnceWith({
					request: request,
					signal: request.signal,
					params: {},
					input: undefined,
				});
			}
		});

		it('handles procedures returning json', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: null,
				output: {
					type: 'lex',
					schema: v.object({
						did: v.didString(),
					}),
				},
			});

			const router = new XRPCRouter();
			router.addProcedure(procedureSchema, {
				async handler() {
					return json({ did: 'did:web:example.com' });
				},
			});

			const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });
			const response = await router.fetch(request);

			expect(response.status).toBe(200);

			expect(await response.json()).toEqual({
				did: 'did:web:example.com',
			});
		});

		it('handles procedures throwing', async () => {
			const procedureSchema = v.procedure('com.example.procedure', {
				params: null,
				input: null,
				output: null,
			});

			const router = new XRPCRouter();

			{
				router.addProcedure(procedureSchema, {
					async handler() {
						throw new InvalidRequestError({ message: 'invalid user' });
					},
				});

				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });
				const response = await router.fetch(request);

				expect(response.status).toBe(400);

				expect(await response.json()).toEqual({
					error: 'InvalidRequest',
					message: 'invalid user',
				});
			}

			{
				router.addProcedure(procedureSchema, {
					async handler() {
						throw Response.json({ hello: 'world' });
					},
				});

				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });
				const response = await router.fetch(request);

				expect(response.status).toBe(200);

				expect(await response.json()).toEqual({
					hello: 'world',
				});
			}

			{
				router.addProcedure(procedureSchema, {
					async handler() {
						throw new Error('whoops');
					},
				});

				const request = new Request('https://example.com/xrpc/com.example.procedure', { method: 'POST' });
				const response = await router.fetch(request);

				expect(response.status).toBe(500);

				expect(await response.json()).toEqual({
					error: 'InternalServerError',
					message: 'an exception happened whilst processing this request',
				});
			}
		});
	});

	describe('middlewares', () => {
		it('runs middlewares in order and allows modifying responses', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const order: string[] = [];

			const router = new XRPCRouter({
				middlewares: [
					async (request, next) => {
						order.push('mw1:before');
						const response = await next(request);
						order.push('mw1:after');
						response.headers.set('x-mw1', '1');
						return response;
					},
					async (request, next) => {
						order.push('mw2:before');
						const response = await next(request);
						order.push('mw2:after');
						response.headers.set('x-mw2', '2');
						return response;
					},
				],
			});

			router.addQuery(querySchema, {
				async handler() {
					order.push('handler');
				},
			});

			const response = await router.fetch(new Request('https://example.com/xrpc/com.example.query'));

			expect(response.status).toBe(200);
			expect(order).toEqual(['mw1:before', 'mw2:before', 'handler', 'mw2:after', 'mw1:after']);
			expect(response.headers.get('x-mw1')).toBe('1');
			expect(response.headers.get('x-mw2')).toBe('2');
		});

		it('allows a middleware to short-circuit before reaching the route handler', async () => {
			const querySchema = v.query('com.example.query', {
				params: null,
				output: null,
			});

			const handler = vi.fn();
			const router = new XRPCRouter({
				middlewares: [
					async () => {
						return new Response('blocked', { status: 403 });
					},
				],
			});

			router.addQuery(querySchema, { handler });

			const response = await router.fetch(new Request('https://example.com/xrpc/com.example.query'));

			expect(response.status).toBe(403);
			expect(await response.text()).toBe('blocked');
			expect(handler).not.toHaveBeenCalled();
		});
	});

	describe('subscription', () => {
		it('throws when adding a subscription without a WebSocket adapter', () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const router = new XRPCRouter();
			expect(() => {
				router.addSubscription(subscriptionSchema, {
					async *handler() {},
				});
			}).toThrow('WebSocket adapter not configured');
		});

		it('handles subscriptions', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ random: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { random: 123 };
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			await session.closed;

			expect(decodeFrames(session.frames)).toEqual([{ header: { op: 1 }, body: { random: 123 } }]);
		});

		it('handles namespaced subscriptions', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(
				{ mainSchema: subscriptionSchema },
				{
					async *handler() {
						yield { seq: 7 };
					},
				},
			);

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			await session.closed;

			expect(decodeFrames(session.frames)).toEqual([{ header: { op: 1 }, body: { seq: 7 } }]);
		});

		it('handles subscription with relative and external variants', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.variant([
					v.object({ $type: v.literal('com.example.subscription#foo'), foo: v.string() }),
					v.object({ $type: v.literal('com.example.subscription#bar'), bar: v.integer() }),
					v.object({ $type: v.literal('com.other.defs#baz'), baz: v.boolean() }),
				]),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { $type: 'com.example.subscription#foo', foo: 'foo' };
					yield { $type: 'com.example.subscription#bar', bar: 123 };
					yield { $type: 'com.other.defs#baz', baz: true };
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			await session.closed;

			expect(decodeFrames(session.frames)).toEqual([
				{ header: { op: 1, t: '#foo' }, body: { foo: 'foo' } },
				{ header: { op: 1, t: '#bar' }, body: { bar: 123 } },
				{ header: { op: 1, t: 'com.other.defs#baz' }, body: { baz: true } },
			]);
		});

		it('handles subscriptions with params and rejects invalid params before upgrade', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: v.object({ cursor: v.optional(v.integer()) }),
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const upgradeSpy = vi.spyOn(ws.adapter, 'upgrade');
			const router = new XRPCRouter({ websocket: ws.adapter });

			let receivedCursor: number | undefined;

			router.addSubscription(subscriptionSchema, {
				async *handler({ params }) {
					receivedCursor = params.cursor;
					yield { seq: params.cursor ?? 0 };
				},
			});

			{
				const response = await router.fetch(
					new Request('http://localhost/xrpc/com.example.subscription?cursor=notanint', {
						headers: { connection: 'upgrade', upgrade: 'websocket' },
					}),
				);

				expect(response.status).toBe(400);
				expect(upgradeSpy).not.toHaveBeenCalled();
			}

			{
				const session = await ws.subscribe(router, `/xrpc/com.example.subscription?cursor=42`);
				await session.closed;

				expect(receivedCursor).toBe(42);
			}
		});

		it('handles multiple subscription messages', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { seq: 1 };
					yield { seq: 2 };
					yield { seq: 3 };
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			await session.closed;

			expect(decodeFrames(session.frames)).toEqual([
				{ header: { op: 1 }, body: { seq: 1 } },
				{ header: { op: 1 }, body: { seq: 2 } },
				{ header: { op: 1 }, body: { seq: 3 } },
			]);
		});

		it('awaits async send() and drain() and stops before next yield if aborted during drain', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const events: string[] = [];
			const drainGate = Promise.withResolvers<void>();
			let drainCalls = 0;

			const ws = createMockWebSocket({
				send: async () => {
					events.push('send:start');
					await Promise.resolve();
					events.push('send:end');
				},
				drain: async (signal) => {
					events.push('drain:start');
					if (++drainCalls === 2) {
						await new Promise<void>((resolve) => {
							signal.addEventListener('abort', () => resolve(), { once: true });
							drainGate.resolve();
						});
					}
					events.push('drain:end');
				},
			});

			const router = new XRPCRouter({ websocket: ws.adapter });

			let yieldedThird = false;
			router.addSubscription(subscriptionSchema, {
				async *handler() {
					events.push('yield:0');
					yield { seq: 0 };
					events.push('yield:1');
					yield { seq: 1 };
					yieldedThird = true;
					yield { seq: 2 };
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			await drainGate.promise;
			session.disconnect();
			await session.closed;

			expect(yieldedThird).toBe(false);
			expect(events).toEqual([
				'yield:0',
				'send:start',
				'send:end',
				'drain:start',
				'drain:end',
				'yield:1',
				'send:start',
				'send:end',
				'drain:start',
				'drain:end',
			]);
		});

		it('stops sending when client disconnects', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			const aborted = Promise.withResolvers<void>();
			let messageCount = 0;

			router.addSubscription(subscriptionSchema, {
				async *handler({ signal }) {
					try {
						while (!signal.aborted) {
							yield { seq: messageCount++ };
						}
					} finally {
						aborted.resolve();
					}
				},
			});

			let received = 0;
			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
				onMessage(_data, disconnect) {
					if (++received === 2) {
						disconnect();
					}
				},
			});

			await session.closed;
			await aborted.promise;

			expect(decodeFrames(session.frames)).toEqual([
				{ header: { op: 1 }, body: { seq: 0 } },
				{ header: { op: 1 }, body: { seq: 1 } },
			]);
		});

		it('sends error frame on XRPCSubscriptionError', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { seq: 1 };

					throw new XRPCSubscriptionError({
						error: 'FutureCursor',
						message: 'Cursor is in the future',
					});
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			const closeEvent = await session.closed;

			expect(closeEvent).toEqual({ code: 1008, reason: 'FutureCursor' });
			expect(decodeFrames(session.frames)).toEqual([
				{ header: { op: 1 }, body: { seq: 1 } },
				{ header: { op: -1 }, body: { error: 'FutureCursor', message: 'Cursor is in the future' } },
			]);
		});

		it('accepts multi-token Connection headers and rejects non-WebSocket upgrades', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { seq: 1 };
				},
			});

			// multi-token Connection header (e.g. Firefox / reverse proxies)
			{
				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
					connectionHeader: 'keep-alive, Upgrade',
				});
				await session.closed;

				expect(decodeFrames(session.frames)).toEqual([{ header: { op: 1 }, body: { seq: 1 } }]);
			}

			// missing upgrade headers
			{
				const request = new Request('http://localhost/xrpc/com.example.subscription');
				const response = await router.fetch(request);
				const body = await response.json();

				expect(response.status).toBe(400);
				expect(body).toEqual(expect.objectContaining({ error: 'InvalidRequest' }));
			}

			// Connection header without the upgrade token (e.g. substring "upgraded")
			{
				const request = new Request('http://localhost/xrpc/com.example.subscription', {
					headers: { connection: 'keep-alive, upgraded', upgrade: 'websocket' },
				});
				const response = await router.fetch(request);
				expect(response.status).toBe(400);
			}
		});

		it('returns 400 when WebSocket adapter declines the upgrade', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const router = new XRPCRouter({
				websocket: {
					upgrade: () => undefined,
				},
			});

			router.addSubscription(subscriptionSchema, {
				async *handler() {},
			});

			const response = await router.fetch(
				new Request('http://localhost/xrpc/com.example.subscription', {
					headers: { connection: 'upgrade', upgrade: 'websocket' },
				}),
			);

			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: 'InvalidRequest',
				message: 'WebSocket upgrade failed',
			});
		});

		it('invokes onSocketError for unexpected subscription errors and swallows observer throws', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const onSocketError = vi.fn(() => {
				throw new Error('observer boom');
			});
			const router = new XRPCRouter({ websocket: ws.adapter, onSocketError });

			router.addSubscription(subscriptionSchema, {
				// oxlint-disable-next-line require-yield
				async *handler() {
					throw new Error('boom');
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			const closeEvent = await session.closed;

			expect(closeEvent).toEqual({ code: 1011, reason: 'internal server error' });
			expect(onSocketError).toHaveBeenCalledExactlyOnceWith({
				error: expect.objectContaining({ message: 'boom' }),
				request: expect.any(Request),
			});
		});

		it('does not invoke onSocketError on XRPCSubscriptionError or aborted requests', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const onSocketError = vi.fn();
			const router = new XRPCRouter({ websocket: ws.adapter, onSocketError });

			{
				router.addSubscription(subscriptionSchema, {
					// oxlint-disable-next-line require-yield
					async *handler() {
						throw new XRPCSubscriptionError({ error: 'FutureCursor' });
					},
				});

				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
				await session.closed;
			}

			{
				const controller = new AbortController();
				router.addSubscription(subscriptionSchema, {
					// oxlint-disable-next-line require-yield
					async *handler() {
						controller.abort();
						throw new Error('aborted');
					},
				});

				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
					signal: controller.signal,
				});
				await session.closed;
			}

			expect(onSocketError).not.toHaveBeenCalled();
		});

		it('negotiates xrpc.v1.json and frames messages and errors as JSON text', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.variant([
					v.object({ $type: v.literal('com.example.subscription#foo'), foo: v.string() }),
					v.object({ $type: v.literal('com.other.defs#bar'), bar: v.integer() }),
				]),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			let observedSubprotocol: string | undefined;

			router.addSubscription(subscriptionSchema, {
				async *handler({ subprotocol }) {
					observedSubprotocol = subprotocol;
					yield { $type: 'com.example.subscription#foo', foo: 'hello' };
					yield { $type: 'com.other.defs#bar', bar: 42 };
					throw new XRPCSubscriptionError({ error: 'FutureCursor', message: 'too far ahead' });
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
				protocols: ['xrpc.v1.json'],
			});
			await session.closed;

			expect(session.protocol).toBe('xrpc.v1.json');
			expect(observedSubprotocol).toBe('xrpc.v1.json');
			expect(session.frames).toEqual([
				JSON.stringify({
					$type: 'message',
					payload: { $type: 'com.example.subscription#foo', foo: 'hello' },
				}),
				JSON.stringify({
					$type: 'message',
					payload: { $type: 'com.other.defs#bar', bar: 42 },
				}),
				JSON.stringify({
					$type: 'error',
					error: 'FutureCursor',
					message: 'too far ahead',
				}),
			]);
		});

		it('omits empty message on v1 error frames', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				// oxlint-disable-next-line require-yield
				async *handler() {
					throw new XRPCSubscriptionError({ error: 'ConsumerTooSlow' });
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
				protocols: ['xrpc.v1.json'],
			});
			await session.closed;

			expect(session.frames).toEqual([JSON.stringify({ $type: 'error', error: 'ConsumerTooSlow' })]);
		});

		it('negotiates xrpc.v1.cbor and frames messages and errors as single CBOR objects', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.variant([v.object({ $type: v.literal('com.example.subscription#foo'), foo: v.string() })]),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			let observedSubprotocol: string | undefined;

			router.addSubscription(subscriptionSchema, {
				async *handler({ subprotocol }) {
					observedSubprotocol = subprotocol;
					yield { $type: 'com.example.subscription#foo', foo: 'cbor' };
					throw new XRPCSubscriptionError({ error: 'ConsumerTooSlow', message: 'back off' });
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
				protocols: ['xrpc.v1.cbor'],
			});
			await session.closed;

			expect(session.protocol).toBe('xrpc.v1.cbor');
			expect(observedSubprotocol).toBe('xrpc.v1.cbor');
			expect(session.frames).toHaveLength(2);
			expect(decodeV1CborFrame(session.frames[0])).toEqual({
				$type: 'message',
				payload: { $type: 'com.example.subscription#foo', foo: 'cbor' },
			});
			expect(decodeV1CborFrame(session.frames[1])).toEqual({
				$type: 'error',
				error: 'ConsumerTooSlow',
				message: 'back off',
			});
		});

		it('echoes xrpc.v0.cbor when explicitly offered', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { seq: 1 };
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
				protocols: ['xrpc.v0.cbor'],
			});
			await session.closed;

			expect(session.protocol).toBe('xrpc.v0.cbor');
			expect(decodeFrames(session.frames)).toEqual([{ header: { op: 1 }, body: { seq: 1 } }]);
		});

		it('honors client preference order and matches subprotocols case-sensitively', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				async *handler() {
					yield { seq: 1 };
				},
			});

			{
				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
					protocols: ['unknown.proto', 'xrpc.v1.cbor', 'xrpc.v1.json'],
				});
				await session.closed;

				expect(session.protocol).toBe('xrpc.v1.cbor');
				expect(decodeV1CborFrame(session.frames[0])).toEqual({
					$type: 'message',
					payload: { seq: 1 },
				});
			}

			{
				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
					protocols: ['XRPC.V1.JSON'],
				});
				await session.closed;

				expect(session.protocol).toBeUndefined();
				expect(decodeFrames(session.frames)).toEqual([{ header: { op: 1 }, body: { seq: 1 } }]);
			}
		});

		it('falls back to the lexicon-declared subprotocol when unnegotiated', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.variant([
					v.object({ $type: v.literal('com.example.subscription#evt'), seq: v.integer() }),
				]),
				subprotocol: 'xrpc.v1.json',
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			let observedSubprotocol: string | undefined;

			router.addSubscription(subscriptionSchema, {
				async *handler({ subprotocol }) {
					observedSubprotocol = subprotocol;
					yield { $type: 'com.example.subscription#evt', seq: 9 };
				},
			});

			const session = await ws.subscribe(router, `/xrpc/com.example.subscription`);
			await session.closed;

			expect(session.protocol).toBeUndefined();
			expect(observedSubprotocol).toBe('xrpc.v1.json');
			expect(session.frames).toEqual([
				JSON.stringify({
					$type: 'message',
					payload: { $type: 'com.example.subscription#evt', seq: 9 },
				}),
			]);
		});

		it('restricts negotiated subprotocols when config.subprotocols is specified', async () => {
			const subscriptionSchema = v.subscription('com.example.subscription', {
				params: null,
				message: v.object({ seq: v.integer() }),
				subprotocol: 'xrpc.v1.json',
			});

			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			router.addSubscription(subscriptionSchema, {
				subprotocols: ['xrpc.v1.json'],
				async *handler() {
					yield { seq: 5 };
				},
			});

			{
				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
					protocols: ['xrpc.v0.cbor'],
				});
				await session.closed;

				expect(session.protocol).toBeUndefined();
				expect(session.frames).toEqual([JSON.stringify({ $type: 'message', payload: { seq: 5 } })]);
			}

			{
				const session = await ws.subscribe(router, `/xrpc/com.example.subscription`, {
					protocols: ['xrpc.v0.cbor', 'xrpc.v1.json'],
				});
				await session.closed;

				expect(session.protocol).toBe('xrpc.v1.json');
				expect(session.frames).toEqual([JSON.stringify({ $type: 'message', payload: { seq: 5 } })]);
			}
		});

		it('throws when adding a subscription with invalid subprotocol configuration', () => {
			const ws = createMockWebSocket();
			const router = new XRPCRouter({ websocket: ws.adapter });

			expect(() => {
				const schema = v.subscription('com.example.custom', {
					params: null,
					message: v.object({ seq: v.integer() }),
					subprotocol: 'acme.custom.v1',
				});
				router.addSubscription(schema, { async *handler() {} });
			}).toThrow('unsupported XRPC subscription subprotocol: acme.custom.v1');

			expect(() => {
				const schema = v.subscription('com.example.default', {
					params: null,
					message: v.object({ seq: v.integer() }),
				});
				router.addSubscription(schema, {
					subprotocols: ['xrpc.v0.cbor', 'acme.custom.v1'],
					async *handler() {},
				});
			}).toThrow('unsupported XRPC subscription subprotocol: acme.custom.v1');

			expect(() => {
				const schema = v.subscription('com.example.missingDefault', {
					params: null,
					message: v.object({ seq: v.integer() }),
				});
				router.addSubscription(schema, {
					subprotocols: ['xrpc.v1.json'],
					async *handler() {},
				});
			}).toThrow('configured subprotocols must include the lexicon default (xrpc.v0.cbor)');
		});
	});
});

interface MockCloseEvent {
	code: number;
	reason: string;
}

interface MockWebSocketOptions {
	send?: (data: string | Uint8Array) => void | Promise<void>;
	drain?: (signal: AbortSignal) => void | Promise<void>;
}

interface MockSubscriptionSession {
	protocol: string | undefined;
	frames: (string | Uint8Array)[];
	closed: Promise<MockCloseEvent>;
	disconnect(): void;
}

const createMockWebSocket = (options: MockWebSocketOptions = {}) => {
	let capturedHandler: ((ws: WebSocketConnection) => void | Promise<void>) | null = null;
	let capturedProtocol: string | undefined;

	const takeHandler = () => {
		const handler = capturedHandler;
		capturedHandler = null;
		return handler;
	};

	const adapter: WebSocketAdapter = {
		upgrade(_request, handler, upgradeOptions) {
			capturedHandler = handler;
			capturedProtocol = upgradeOptions?.protocol;
			return new Response(null);
		},
	};

	const subscribe = async (
		router: XRPCRouter,
		url: string,
		subscribeOptions: {
			connectionHeader?: string;
			protocols?: string[];
			signal?: AbortSignal;
			onMessage?: (data: string | Uint8Array, disconnect: () => void) => void;
		} = {},
	): Promise<MockSubscriptionSession> => {
		capturedHandler = null;
		capturedProtocol = undefined;

		const headers = new Headers({
			upgrade: 'websocket',
			connection: subscribeOptions.connectionHeader ?? 'upgrade',
		});

		if (subscribeOptions.protocols !== undefined) {
			headers.set('sec-websocket-protocol', subscribeOptions.protocols.join(', '));
		}

		const request = new Request(new URL(url, 'http://localhost'), {
			headers: headers,
			signal: subscribeOptions.signal,
		});

		await router.fetch(request);

		const handler = takeHandler();
		if (handler === null) {
			throw new Error(`WebSocket upgrade succeeded but no handler was set`);
		}

		const frames: (string | Uint8Array)[] = [];
		const closed = Promise.withResolvers<MockCloseEvent>();
		const controller = new AbortController();
		const signal = controller.signal;

		const close = (code = 1000, reason = '') => {
			if (!signal.aborted) {
				controller.abort();
				closed.resolve({ code, reason });
			}
		};

		const connection: WebSocketConnection = {
			signal: signal,
			send(data) {
				frames.push(data);
				subscribeOptions.onMessage?.(data, () => close(1000, ''));
				return options.send?.(data);
			},
			drain() {
				return options.drain?.(signal);
			},
			close,
		};

		const session: MockSubscriptionSession = {
			protocol: capturedProtocol,
			frames,
			closed: closed.promise,
			disconnect() {
				close(1000, '');
			},
		};

		void handler(connection);

		return session;
	};

	return { adapter, subscribe };
};

interface Frame {
	header: unknown;
	body: unknown;
}

function decodeFrame(frame: string | Uint8Array): Frame {
	if (typeof frame === 'string') {
		throw new Error(`expected binary frame, got text frame`);
	}

	const [header, remainder] = decodeFirst(frame);
	const body = decode(remainder);

	return { header, body };
}

function decodeV1CborFrame(frame: string | Uint8Array | undefined): unknown {
	if (!(frame instanceof Uint8Array)) {
		throw new Error(`expected binary frame`);
	}

	return decode(frame);
}

function decodeFrames(frames: (string | Uint8Array)[]): Frame[] {
	return frames.map((frame) => decodeFrame(frame));
}
