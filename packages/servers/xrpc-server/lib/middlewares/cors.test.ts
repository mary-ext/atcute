import * as v from '@atcute/lexicons/validations';

import { describe, expect, it, vi } from 'vitest';

import { XRPCRouter } from '../main/router.ts';

import { cors } from './cors.ts';

describe('cors middleware', () => {
	it('sets access-control-allow-origin to * or echoes Origin on normal requests', async () => {
		const middleware = cors();
		const next = vi.fn(async () => new Response('ok'));

		{
			const response = await middleware(new Request('https://example.com/xrpc/com.example.ping'), next);
			expect(response.headers.get('access-control-allow-origin')).toBe('*');
			expect(response.headers.has('access-control-expose-headers')).toBe(false);
		}

		{
			const response = await middleware(
				new Request('https://example.com/xrpc/com.example.ping', {
					headers: { origin: 'https://app.example' },
				}),
				next,
			);
			expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
		}
	});

	it('answers OPTIONS preflight requests with 204 and merged allowed headers', async () => {
		const middleware = cors({
			allowedHeaders: ['X-Custom', 'Authorization'],
		});
		const next = vi.fn(async () => new Response('unreachable'));

		const response = await middleware(
			new Request('https://example.com/xrpc/com.example.ping', {
				method: 'OPTIONS',
				headers: { origin: 'https://app.example' },
			}),
			next,
		);

		expect(next).not.toHaveBeenCalled();
		expect(response.status).toBe(204);
		expect(response.headers.get('access-control-max-age')).toBe('86400');
		expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
		expect(response.headers.get('access-control-allow-headers')).toBe(
			'atproto-accept-labelers,atproto-proxy,authorization,content-type,dpop,x-custom',
		);
		expect(response.headers.has('access-control-allow-private-network')).toBe(false);
	});

	it('handles allowPrivateNetwork on preflight requests', async () => {
		const middleware = cors({ allowPrivateNetwork: true });
		const next = vi.fn(async () => new Response('unreachable'));

		{
			const response = await middleware(
				new Request('https://example.com/xrpc/com.example.ping', {
					method: 'OPTIONS',
					headers: { 'access-control-request-private-network': 'true' },
				}),
				next,
			);
			expect(response.headers.get('access-control-allow-private-network')).toBe('true');
		}

		{
			const response = await middleware(
				new Request('https://example.com/xrpc/com.example.ping', { method: 'OPTIONS' }),
				next,
			);
			expect(response.headers.has('access-control-allow-private-network')).toBe(false);
		}
	});

	it('exposes only response headers that are actually present', async () => {
		const middleware = cors({
			exposedHeaders: ['X-Trace-Id', 'X-Missing'],
		});

		const response = await middleware(new Request('https://example.com/xrpc/com.example.ping'), async () => {
			return new Response('ok', {
				headers: {
					'dpop-nonce': 'abc',
					'x-trace-id': '123',
					'x-unlisted': 'hidden',
				},
			});
		});

		expect(response.headers.get('access-control-expose-headers')).toBe('dpop-nonce,x-trace-id');
	});

	it('skips CORS for exact and wildcard-excluded NSIDs', async () => {
		const middleware = cors({
			exclude: ['com.example.exact', 'com.example.internal.*'],
		});
		const next = vi.fn(async () => new Response('ok'));

		// exact match bypasses both GET and OPTIONS
		{
			const response = await middleware(
				new Request('https://example.com/xrpc/com.example.exact', { method: 'OPTIONS' }),
				next,
			);
			expect(response.status).toBe(200);
			expect(response.headers.has('access-control-allow-origin')).toBe(false);
		}

		// wildcard prefix match bypasses CORS
		{
			const response = await middleware(
				new Request('https://example.com/xrpc/com.example.internal.secret'),
				next,
			);
			expect(response.headers.has('access-control-allow-origin')).toBe(false);
		}

		// non-matching NSID and non-/xrpc/ paths still get CORS
		{
			const response = await middleware(
				new Request('https://example.com/xrpc/com.example.internalOther'),
				next,
			);
			expect(response.headers.get('access-control-allow-origin')).toBe('*');
		}

		{
			const response = await middleware(new Request('https://example.com/other'), next);
			expect(response.headers.get('access-control-allow-origin')).toBe('*');
		}
	});

	it('integrates with XRPCRouter', async () => {
		const querySchema = v.query('com.example.ping', {
			params: null,
			output: null,
		});

		const router = new XRPCRouter({
			middlewares: [cors()],
		});
		router.addQuery(querySchema, {
			async handler() {
				return new Response(null, { headers: { 'ratelimit-remaining': '99' } });
			},
		});

		const response = await router.fetch(
			new Request('https://example.com/xrpc/com.example.ping', {
				headers: { origin: 'https://bsky.app' },
			}),
		);

		expect(response.status).toBe(200);
		expect(response.headers.get('access-control-allow-origin')).toBe('https://bsky.app');
		expect(response.headers.get('access-control-expose-headers')).toBe('ratelimit-remaining');
	});
});
