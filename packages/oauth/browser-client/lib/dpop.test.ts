import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it, vi } from 'vitest';

import { TEST_ISSUER, TEST_PDS, asRequest, decodeJwtSegment, useTestEnv } from './_test-util/harness.ts';
import { createDpopProofSigner, generateDpopKey, sha256Base64Url } from './crypto.ts';
import { dpopFetch } from './dpop.ts';
import { getDpopNonce, setDpopNonce } from './store.ts';

const env = useTestEnv();

const makeNonceChallenge = (): Response => {
	return new Response(null, {
		status: 401,
		headers: {
			'www-authenticate': 'DPoP error="use_dpop_nonce"',
			'dpop-nonce': `nonce-${Math.random()}`,
		},
	});
};

describe('dpopFetch', () => {
	describe('proof construction', () => {
		it('sets htm, strips query/fragment from htu, and computes ath only for DPoP authorization', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);
			const payloads: Array<Record<string, unknown>> = [];

			env.mockFetch.mockImplementation(async (input) => {
				const req = asRequest(input);
				payloads.push(decodeJwtSegment(req.headers.get('dpop')!.split('.')[1]!));
				return Response.json({ ok: true });
			});

			await dpopFetch(sign, 'resource-server', new URL(`${TEST_PDS}/xrpc/one?foo=1#frag`), {
				method: 'post',
				headers: { authorization: 'DPoP token-a' },
			});
			await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/two?bar=2`, {
				headers: { authorization: 'DPoP token-b' },
			});
			await dpopFetch(sign, 'resource-server', new Request(`${TEST_PDS}/xrpc/three?baz=3`), {
				headers: { authorization: 'Bearer ignored-token' },
			});

			expect(payloads[0]).toMatchObject({
				htm: 'POST',
				htu: `${TEST_PDS}/xrpc/one`,
				ath: await sha256Base64Url('token-a'),
			});
			expect(payloads[1]).toMatchObject({
				htm: 'GET',
				htu: `${TEST_PDS}/xrpc/two`,
				ath: await sha256Base64Url('token-b'),
			});
			expect(payloads[2]).toMatchObject({
				htm: 'GET',
				htu: `${TEST_PDS}/xrpc/three`,
			});
			expect(payloads[2]?.ath).toBeUndefined();
		});
	});

	describe('nonce retries', () => {
		it('retries once on resource-server 401 use_dpop_nonce and stores updated nonce from retry response', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);
			const seenNonces: Array<string | undefined> = [];

			env.mockFetch.mockImplementation(async (input) => {
				const payload = decodeJwtSegment(asRequest(input).headers.get('dpop')!.split('.')[1]!);
				seenNonces.push(payload.nonce);

				if (payload.nonce === undefined) {
					return new Response(null, {
						status: 401,
						headers: {
							'www-authenticate': 'DPoP error="use_dpop_nonce"',
							'dpop-nonce': 'nonce-1',
						},
					});
				}

				return Response.json({ ok: true }, { headers: { 'dpop-nonce': 'nonce-2' } });
			});

			const res = await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/test`, {
				headers: { authorization: 'DPoP tok' },
			});

			expect(res.status).toBe(200);
			expect(seenNonces).toEqual([undefined, 'nonce-1']);
			expect(getDpopNonce(TEST_PDS)?.value).toBe('nonce-2');
		});

		it('does not retry resource-server 401 when dpop-nonce is missing, unchanged, or error is not use_dpop_nonce', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);
			setDpopNonce(TEST_PDS, 'same-nonce');

			// missing dpop-nonce
			env.mockFetch.mockResolvedValueOnce(
				new Response(null, {
					status: 401,
					headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"' },
				}),
			);
			expect((await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/a`)).status).toBe(401);
			expect(env.mockFetch).toHaveBeenCalledTimes(1);

			// unchanged dpop-nonce
			env.mockFetch.mockResolvedValueOnce(
				new Response(null, {
					status: 401,
					headers: {
						'www-authenticate': 'DPoP error="use_dpop_nonce"',
						'dpop-nonce': 'same-nonce',
					},
				}),
			);
			expect((await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/b`)).status).toBe(401);
			expect(env.mockFetch).toHaveBeenCalledTimes(2);

			// different error code (invalid_token) even with fresh dpop-nonce
			env.mockFetch.mockResolvedValueOnce(
				new Response(null, {
					status: 401,
					headers: {
						'www-authenticate': 'DPoP error="invalid_token"',
						'dpop-nonce': 'newer-nonce',
					},
				}),
			);
			expect((await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/c`)).status).toBe(401);
			expect(env.mockFetch).toHaveBeenCalledTimes(3);
			expect(getDpopNonce(TEST_PDS)?.value).toBe('newer-nonce');
		});

		it('retries auth-server 400 use_dpop_nonce with replayed body, and skips other 400 responses', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);
			const seenBodies: string[] = [];
			const seenNonces: Array<string | undefined> = [];

			env.mockFetch.mockImplementation(async (input) => {
				const req = asRequest(input);
				const payload = decodeJwtSegment(req.headers.get('dpop')!.split('.')[1]!);
				seenNonces.push(payload.nonce);
				seenBodies.push(await req.text());

				if (payload.nonce !== 'as-nonce-1') {
					return Response.json(
						{ error: 'use_dpop_nonce' },
						{ status: 400, headers: { 'dpop-nonce': 'as-nonce-1' } },
					);
				}

				return Response.json({ request_uri: 'urn:ok' }, { status: 201 });
			});

			const okRes = await dpopFetch(sign, 'auth-server', `${TEST_ISSUER}/oauth/par`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: 'client_id=foo',
			});

			expect(okRes.status).toBe(201);
			expect(seenNonces).toEqual([undefined, 'as-nonce-1']);
			expect(seenBodies).toEqual(['client_id=foo', 'client_id=foo']);

			// non-nonce 400 JSON leaves response body readable
			env.mockFetch.mockClear();
			env.mockFetch.mockResolvedValueOnce(
				Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'dpop-nonce': 'as-nonce-2' } }),
			);
			const errRes = await dpopFetch(sign, 'auth-server', `${TEST_ISSUER}/oauth/par`, {
				method: 'POST',
				body: 'client_id=foo',
			});
			expect(errRes.status).toBe(400);
			expect(env.mockFetch).toHaveBeenCalledTimes(1);
			await expect(errRes.json()).resolves.toEqual({ error: 'invalid_request' });

			// malformed JSON, JSON null, and non-JSON 400 do not throw or retry
			env.mockFetch.mockResolvedValueOnce(
				new Response('{bad', {
					status: 400,
					headers: { 'content-type': 'application/json', 'dpop-nonce': 'as-nonce-3' },
				}),
			);
			expect(
				(await dpopFetch(sign, 'auth-server', `${TEST_ISSUER}/oauth/par`, { method: 'POST' })).status,
			).toBe(400);

			env.mockFetch.mockResolvedValueOnce(
				new Response('null', {
					status: 400,
					headers: { 'content-type': 'application/json', 'dpop-nonce': 'as-nonce-4' },
				}),
			);
			expect(
				(await dpopFetch(sign, 'auth-server', `${TEST_ISSUER}/oauth/par`, { method: 'POST' })).status,
			).toBe(400);

			env.mockFetch.mockResolvedValueOnce(
				new Response('bad request', {
					status: 400,
					headers: { 'content-type': 'text/plain', 'dpop-nonce': 'as-nonce-5' },
				}),
			);
			expect(
				(await dpopFetch(sign, 'auth-server', `${TEST_ISSUER}/oauth/par`, { method: 'POST' })).status,
			).toBe(400);
			expect(env.mockFetch).toHaveBeenCalledTimes(4);
		});

		it('skips retry for unrepeatable bodies, but retries GET Request and overridden Request body', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);

			env.mockFetch.mockImplementation(async () => makeNonceChallenge());

			// ReadableStream body
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encodeUtf8('hello'));
					controller.close();
				},
			});
			const streamRes = await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/upload`, {
				method: 'POST',
				body: stream,
				// @ts-expect-error -- Node fetch requires duplex for ReadableStream bodies
				duplex: 'half',
			});
			expect(streamRes.status).toBe(401);
			expect(env.mockFetch).toHaveBeenCalledTimes(1);

			// Request with body and no init.body override
			env.mockFetch.mockClear();
			const reqWithBody = new Request(`${TEST_PDS}/xrpc/upload`, { method: 'POST', body: 'payload' });
			const reqRes = await dpopFetch(sign, 'resource-server', reqWithBody);
			expect(reqRes.status).toBe(401);
			expect(env.mockFetch).toHaveBeenCalledTimes(1);

			// GET Request (no body) IS repeatable
			env.mockFetch.mockClear();
			env.mockFetch
				.mockResolvedValueOnce(makeNonceChallenge())
				.mockResolvedValueOnce(Response.json({ ok: true }));
			const getReq = new Request(`${TEST_PDS}/xrpc/get`);
			expect((await dpopFetch(sign, 'resource-server', getReq)).status).toBe(200);
			expect(env.mockFetch).toHaveBeenCalledTimes(2);

			// Request with body overridden by repeatable init.body IS repeatable
			env.mockFetch.mockClear();
			env.mockFetch
				.mockResolvedValueOnce(makeNonceChallenge())
				.mockResolvedValueOnce(Response.json({ ok: true }));
			const reqOverridden = new Request(`${TEST_PDS}/xrpc/post`, { method: 'POST', body: 'unused' });
			expect((await dpopFetch(sign, 'resource-server', reqOverridden, { body: 'repeatable' })).status).toBe(
				200,
			);
			expect(env.mockFetch).toHaveBeenCalledTimes(2);
		});
	});

	describe('nonce gating and freshness', () => {
		it('gates concurrent cold-start requests per origin so only one probes for a nonce', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);
			const noncesSeen: Array<string | undefined> = [];

			env.mockFetch.mockImplementation(async (input) => {
				const payload = decodeJwtSegment(asRequest(input).headers.get('dpop')!.split('.')[1]!);
				noncesSeen.push(payload.nonce);

				if (payload.nonce !== 'fresh-nonce') {
					return new Response(null, {
						status: 401,
						headers: {
							'www-authenticate': 'DPoP error="use_dpop_nonce"',
							'dpop-nonce': 'fresh-nonce',
						},
					});
				}

				return Response.json({ ok: true }, { headers: { 'dpop-nonce': 'fresh-nonce' } });
			});

			const [res1, res2] = await Promise.all([
				dpopFetch(sign, 'resource-server', new URL(`${TEST_PDS}/xrpc/one`), {
					headers: { authorization: 'DPoP tok' },
				}),
				dpopFetch(sign, 'resource-server', new URL(`${TEST_PDS}/xrpc/two`), {
					headers: { authorization: 'DPoP tok' },
				}),
			]);

			expect(res1.status).toBe(200);
			expect(res2.status).toBe(200);
			expect(env.mockFetch).toHaveBeenCalledTimes(3);
			expect(noncesSeen).toEqual([undefined, 'fresh-nonce', 'fresh-nonce']);
		});

		it('unblocks queued requests if the cold-start probe throws a network error', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);

			const firstGate = Promise.withResolvers<void>();
			let call = 0;

			env.mockFetch.mockImplementation(async () => {
				call++;
				if (call === 1) {
					await firstGate.promise;
					throw new TypeError('network down');
				}
				return Response.json({ ok: true }, { headers: { 'dpop-nonce': 'recovered-nonce' } });
			});

			const p1 = dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/one`);
			const p2 = dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/two`);

			firstGate.resolve();

			await expect(p1).rejects.toThrow('network down');
			const res2 = await p2;
			expect(res2.status).toBe(200);
			expect(getDpopNonce(TEST_PDS)?.value).toBe('recovered-nonce');
		});

		it('does not block forever on a hung cold-start request and preserves the newer gate', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);

			vi.useFakeTimers();
			try {
				const firstEntered = Promise.withResolvers<void>();
				const secondEntered = Promise.withResolvers<void>();
				const hung = Promise.withResolvers<Response>();
				const second = Promise.withResolvers<Response>();
				let calls = 0;

				env.mockFetch.mockImplementation(() => {
					calls++;
					if (calls === 1) {
						firstEntered.resolve();
						return hung.promise;
					}
					if (calls === 2) {
						secondEntered.resolve();
						return second.promise;
					}
					return Promise.resolve(Response.json({ ok: true }));
				});

				const p1 = dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/hung`);
				const p2 = dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/second`);

				await firstEntered.promise;
				expect(calls).toBe(1);

				// after 5s timeout, p2 proceeds and installs its own gate
				await vi.advanceTimersByTimeAsync(5_000);
				await secondEntered.promise;
				expect(calls).toBe(2);

				// p3 arrives and should wait on p2's gate
				const p3 = dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/third`);
				await vi.advanceTimersByTimeAsync(0);
				expect(calls).toBe(2);

				// hung p1 finally resolves without clearing p2's gate
				hung.resolve(Response.json({ slow: true }));
				await p1;
				expect(calls).toBe(2);

				// now p2 resolves with a fresh nonce, unblocking p3
				second.resolve(Response.json({ ok: true }, { headers: { 'dpop-nonce': 'nonce-from-2' } }));
				await Promise.all([p2, p3]);
				expect(calls).toBe(3);
				expect(getDpopNonce(TEST_PDS)?.value).toBe('nonce-from-2');
			} finally {
				vi.useRealTimers();
			}
		});

		it('does not gate follow-up bursts on origins that omit dpop-nonce', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);
			const noNonceOrigin = 'https://no-nonce.example.com';

			env.mockFetch.mockImplementation(async () => Response.json({ ok: true }));
			await dpopFetch(sign, 'resource-server', `${noNonceOrigin}/xrpc/init`);
			expect(getDpopNonce(noNonceOrigin)?.value).toBe('');

			const hung = Promise.withResolvers<Response>();
			env.mockFetch.mockImplementation(async (input) => {
				return asRequest(input).url.endsWith('/a') ? await hung.promise : Response.json({ ok: true });
			});
			const first = dpopFetch(sign, 'resource-server', `${noNonceOrigin}/xrpc/a`);

			// these get through while the first one is still pending
			await dpopFetch(sign, 'resource-server', `${noNonceOrigin}/xrpc/b`);
			await dpopFetch(sign, 'resource-server', `${noNonceOrigin}/xrpc/c`);

			hung.resolve(Response.json({ ok: true }));
			await first;
		});

		it('preserves a known nonce when a transient response omits dpop-nonce', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);

			setDpopNonce(TEST_PDS, 'known-nonce');
			env.mockFetch.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));

			const res = await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/test`);
			expect(res.status).toBe(502);
			expect(getDpopNonce(TEST_PDS)?.value).toBe('known-nonce');
		});

		it('re-stamps a long-lived unchanged nonce once it ages past freshness window', async () => {
			const jwk = await generateDpopKey();
			const sign = createDpopProofSigner(jwk);

			vi.useFakeTimers();
			try {
				setDpopNonce(TEST_PDS, 'long-lived');
				const initialStamp = getDpopNonce(TEST_PDS)!.updatedAt;

				// advance past 3 minute NONCE_FRESHNESS
				vi.advanceTimersByTime(3 * 60 * 1_000 + 1);

				env.mockFetch.mockResolvedValueOnce(
					Response.json({ ok: true }, { headers: { 'dpop-nonce': 'long-lived' } }),
				);

				await dpopFetch(sign, 'resource-server', `${TEST_PDS}/xrpc/test`);
				expect(getDpopNonce(TEST_PDS)!.updatedAt).toBeGreaterThan(initialStamp);
			} finally {
				vi.useRealTimers();
			}
		});
	});
});
