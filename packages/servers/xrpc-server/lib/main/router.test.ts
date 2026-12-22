import * as v from '@atcute/lexicons/validations';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { json } from './response.ts';
import { XRPCRouter, type XRPCRouterOptions } from './router.ts';
import { InvalidRequestError } from './xrpc-error.ts';

const querySchema = v.query('com.example.query', {
	params: v.object({ limit: v.optional(v.integer(), 50) }),
	output: { type: 'lex', schema: v.object({ did: v.didString() }) },
});

const procedure = (input: Parameters<typeof v.procedure>[1]['input']) => {
	return v.procedure('com.example.procedure', { params: null, input, output: null });
};

const send = (router: XRPCRouter, method: string, path: string, init?: RequestInit): Promise<Response> => {
	return router.fetch(new Request(`https://example.com${path}`, { method, ...init }));
};

const waitForAbort = (signal: AbortSignal): Promise<never> => {
	return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
};

describe('routing', () => {
	// the last few would be found on a plain object
	it.each(['/hello', '/xrpc/com.example.unknown', '/xrpc/_health', '/xrpc/constructor', '/xrpc/__proto__'])(
		'hands %s to the not found handler',
		async (path) => {
			await expect(send(new XRPCRouter(), 'GET', path)).resolves.toMatchObject({ status: 404 });

			const handleNotFound = vi.fn(() => new Response('custom', { status: 404 }));
			const response = await send(new XRPCRouter({ handleNotFound }), 'GET', path);

			await expect(response.text()).resolves.toBe('custom');
			expect(handleNotFound).toHaveBeenCalledExactlyOnceWith(expect.any(Request));
		},
	);

	it('answers health checks when given a handler', async () => {
		const router = new XRPCRouter({ handleHealthCheck: () => Response.json({ version: '1.0' }) });
		const response = await send(router, 'GET', '/xrpc/_health');

		await expect(response.json()).resolves.toEqual({ version: '1.0' });
	});

	it.each([
		{
			path: '/xrpc/com.example.query',
			accepts: ['GET', 'HEAD'],
			rejects: ['POST', 'PUT'],
			allow: 'GET, HEAD',
		},
		{ path: '/xrpc/com.example.procedure', accepts: ['POST'], rejects: ['GET', 'HEAD'], allow: 'POST' },
	])('only allows $allow on $path', async ({ path, accepts, rejects, allow }) => {
		const handler = vi.fn();
		const router = new XRPCRouter();
		router.addQuery(querySchema, { handler });
		router.addProcedure(procedure(null), { handler });

		for (const method of accepts) {
			await expect(send(router, method, path)).resolves.toMatchObject({ status: 200 });
		}
		expect(handler).toHaveBeenCalledTimes(accepts.length);

		for (const method of rejects) {
			const response = await send(router, method, path);

			expect(response.status).toBe(405);
			expect(response.headers.get('allow')).toBe(allow);
		}
		expect(handler).toHaveBeenCalledTimes(accepts.length);
	});
});

describe.each([
	['query', 'GET'],
	['procedure', 'POST'],
] as const)('%s', (type, method) => {
	const path = `/xrpc/com.example.${type}`;

	const add = (router: XRPCRouter, handler: (context: any) => Promise<any>) => {
		const shape = {
			params: v.object({ limit: v.optional(v.integer(), 50) }),
			output: { type: 'lex' as const, schema: v.object({ did: v.didString() }) },
		};

		// registers through a namespace, as generated lexicons do
		if (type === 'query') {
			router.addQuery({ mainSchema: v.query('com.example.query', shape) }, { handler });
		} else {
			router.addProcedure(
				{ mainSchema: v.procedure('com.example.procedure', { ...shape, input: null }) },
				{ handler },
			);
		}
	};

	it('calls the handler with parsed params, and returns its response', async () => {
		const router = new XRPCRouter();
		const handler = vi.fn(async () => json({ did: 'did:web:example.com' }));
		add(router, handler);

		const request = new Request(`https://example.com${path}?limit=10&unknown=1`, { method });
		const response = await router.fetch(request);

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ did: 'did:web:example.com' });
		expect(handler).toHaveBeenCalledExactlyOnceWith({
			request,
			signal: request.signal,
			params: { limit: 10 },
		});
	});

	it('rejects invalid params', async () => {
		const router = new XRPCRouter();
		const handler = vi.fn();
		add(router, handler);

		const response = await send(router, method, `${path}?limit=invalid`);

		expect(response.status).toBe(400);
		expect(handler).not.toHaveBeenCalled();
		await expect(response.json()).resolves.toEqual({
			error: 'InvalidRequest',
			message: 'invalid params: invalid_type at .limit (expected integer)',
			'net.kelinci.atcute.issues': [{ code: 'invalid_type', expected: 'integer', path: ['limit'] }],
		});
	});

	it('responds with an empty body when the handler returns nothing', async () => {
		const router = new XRPCRouter();
		add(router, async () => {});

		const response = await send(router, method, path);

		expect(response.status).toBe(200);
		expect(response.body).toBe(null);
	});
});

describe('procedure input', () => {
	const JSON_TYPE = { 'content-type': 'application/json' };
	const CAR_TYPE = { 'content-type': 'application/vnd.ipld.car' };
	const bytes = new TextEncoder().encode('{"did":"did:web:example.com"}');

	const none = procedure(null);
	const lex = procedure({ type: 'lex', schema: v.object({ did: v.didString() }) });
	const anyBlob = procedure({ type: 'blob' });
	const carBlob = procedure({ type: 'blob', encoding: ['application/vnd.ipld.car'] });

	it.each([
		['bytes, expecting none', none, { body: bytes }, 'request body is provided when none was expected'],
		['text, expecting none', none, { body: '{}' }, 'request body is provided when none was expected'],
		['nothing, expecting JSON', lex, {}, 'request body is expected but none was provided'],
		['nothing, expecting a blob', anyBlob, {}, 'request body is expected but none was provided'],
		['untyped JSON', lex, { body: bytes }, 'missing input content type (expected application/json)'],
		['JSON sent as text', lex, { body: '{}' }, 'invalid input content type (expected application/json)'],
		[
			'malformed JSON',
			lex,
			{ body: '{"did":}', headers: JSON_TYPE },
			'invalid request body (failed to parse json)',
		],
		[
			'JSON not matching the schema',
			lex,
			{ body: '{"did":"invalid"}', headers: JSON_TYPE },
			'invalid input: invalid_string_format at .did (expected a did formatted string)',
		],
		[
			'an untyped blob',
			carBlob,
			{ body: bytes },
			'missing input content type (expected application/vnd.ipld.car)',
		],
		[
			'another type of blob',
			carBlob,
			{ body: bytes, headers: JSON_TYPE },
			'invalid input content type (expected application/vnd.ipld.car)',
		],
	])('rejects %s', async (_name, schema, init, message) => {
		const router = new XRPCRouter();
		const handler = vi.fn();
		router.addProcedure(schema, { handler });

		const response = await send(router, 'POST', '/xrpc/com.example.procedure', init);

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({ error: 'InvalidRequest', message });
		expect(handler).not.toHaveBeenCalled();
	});

	it('passes parsed JSON to the handler', async () => {
		const router = new XRPCRouter();
		const handler = vi.fn();
		router.addProcedure(lex, { handler });

		await send(router, 'POST', '/xrpc/com.example.procedure', { body: bytes, headers: JSON_TYPE });

		expect(handler).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ input: { did: 'did:web:example.com' } }),
		);
	});

	it.each([
		['any type', anyBlob],
		['a matching type', carBlob],
	])('leaves blobs of %s for the handler to read', async (_name, schema) => {
		const router = new XRPCRouter();
		let received: string | undefined;

		router.addProcedure(schema, {
			async handler({ request }) {
				received = await request.text();
			},
		});

		const response = await send(router, 'POST', '/xrpc/com.example.procedure', {
			body: 'hello world',
			headers: CAR_TYPE,
		});

		expect(response.status).toBe(200);
		expect(received).toBe('hello world');
	});
});

describe('errors', () => {
	const onError = vi.fn();

	beforeEach(() => {
		onError.mockReset();
	});

	/** sends a request whose handler throws, both through a route and through the health check */
	const sendThrowing = async (error: unknown, options?: XRPCRouterOptions) => {
		const handler = async () => {
			throw error;
		};
		const router = new XRPCRouter({ onError, handleHealthCheck: handler, ...options });
		router.addQuery(querySchema, { handler });

		const response = await send(router, 'GET', '/xrpc/com.example.query');
		const healthResponse = await send(router, 'GET', '/xrpc/_health');
		expect(healthResponse.status).toBe(response.status);

		return response;
	};

	it('responds with thrown XRPC errors without reporting them', async () => {
		const response = await sendThrowing(new InvalidRequestError({ message: 'invalid user' }));

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ error: 'InvalidRequest', message: 'invalid user' });
		expect(onError).not.toHaveBeenCalled();
	});

	it('responds with thrown responses without reporting them', async () => {
		const thrown = new Response('custom', { status: 418 });

		await expect(sendThrowing(thrown)).resolves.toBe(thrown);
		expect(onError).not.toHaveBeenCalled();
	});

	it('hides unexpected errors from the client, and reports them', async () => {
		onError.mockImplementation(() => {
			throw new Error('observer boom');
		});

		const error = new Error('boom');
		const response = await sendThrowing(error);

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({
			error: 'InternalServerError',
			message: 'an exception happened whilst processing this request',
		});
		expect(onError).toHaveBeenCalledTimes(2);
		expect(onError).toHaveBeenCalledWith({ error, request: expect.any(Request) });
	});

	it('lets handleException translate errors', async () => {
		const response = await sendThrowing(new Error('boom'), {
			handleException: (error) => new Response(String(error), { status: 503 }),
		});

		expect(response.status).toBe(503);
		await expect(response.text()).resolves.toBe('Error: boom');
	});

	it.each(['/xrpc/com.example.query', '/xrpc/_health'])(
		'ignores errors from aborted requests to %s',
		async (path) => {
			const handleException = vi.fn();
			const router = new XRPCRouter({
				onError,
				handleException,
				handleHealthCheck: ({ signal }) => waitForAbort(signal),
			});
			router.addQuery(querySchema, { handler: ({ signal }) => waitForAbort(signal) });

			const controller = new AbortController();
			const pending = send(router, 'GET', path, { signal: controller.signal });
			controller.abort();

			const response = await pending;
			expect(response.status).toBe(499);
			expect(response.body).toBe(null);
			expect(handleException).not.toHaveBeenCalled();
			expect(onError).not.toHaveBeenCalled();
		},
	);
});

describe('middlewares', () => {
	it('wrap the handler in order', async () => {
		const events: string[] = [];
		const trace =
			(name: string) => async (request: Request, next: (request: Request) => Promise<Response>) => {
				events.push(`${name}:before`);
				const response = await next(request);
				events.push(`${name}:after`);
				response.headers.append('x-trace', name);
				return response;
			};

		const router = new XRPCRouter({ middlewares: [trace('outer'), trace('inner')] });
		router.addQuery(querySchema, {
			async handler() {
				events.push('handler');
				return json({ did: 'did:web:example.com' });
			},
		});

		const response = await send(router, 'GET', '/xrpc/com.example.query');

		expect(events).toEqual(['outer:before', 'inner:before', 'handler', 'inner:after', 'outer:after']);
		expect(response.headers.get('x-trace')).toBe('inner, outer');
	});

	it('can answer without reaching the handler', async () => {
		const handler = vi.fn();
		const router = new XRPCRouter({ middlewares: [async () => new Response('blocked', { status: 403 })] });
		router.addQuery(querySchema, { handler });

		await expect(send(router, 'GET', '/xrpc/com.example.query')).resolves.toMatchObject({ status: 403 });
		expect(handler).not.toHaveBeenCalled();
	});
});
