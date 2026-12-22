import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it, vi } from 'vitest';

import {
	TEST_DID,
	TEST_ISSUER,
	TEST_PDS,
	asRequest,
	decodeJwtSegment,
	makeInvalidTokenResponse,
	makeSession,
	makeTokenResponse,
	useTestEnv,
} from './_test-util/harness.ts';
import { OAuthResponseError } from './errors.ts';
import { getStoredSession, storeSession } from './sessions.ts';
import { OAuthUserAgent } from './user-agent.ts';

const env = useTestEnv();

describe('OAuthUserAgent', () => {
	it('exposes sub, does not mutate caller init headers, and delegates signOut', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);

		const agent = new OAuthUserAgent(session);
		expect(agent.sub).toBe(TEST_DID);

		const callerHeaders = new Headers({ 'x-custom': '1' });
		env.mockFetch.mockImplementationOnce(async (input) => {
			const req = asRequest(input);
			expect(req.url).toBe(`${TEST_PDS}/xrpc/com.example.test?a=1`);
			expect(req.headers.get('authorization')).toBe('DPoP tok-1');
			expect(req.headers.get('x-custom')).toBe('1');
			expect(req.headers.get('dpop')).toBeTruthy();
			return Response.json({ ok: true });
		});

		const res = await agent.handle('/xrpc/com.example.test?a=1', { headers: callerHeaders });
		expect(res.status).toBe(200);
		expect(callerHeaders.has('authorization')).toBe(false);

		env.mockFetch.mockResolvedValueOnce(new Response(null, { status: 200 }));
		await agent.signOut();
		expect(getStoredSession(TEST_DID)).toBeUndefined();
	});

	it('proactively refreshes stale tokens and retries once on 401 DPoP or Bearer invalid_token', async () => {
		const stale = await makeSession({
			access: 'expired-tok',
			refresh: 'ref-1',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		const agent = new OAuthUserAgent(stale);
		const seenAuthHeaders: string[] = [];

		env.mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			if (req.url === `${TEST_ISSUER}/oauth/token`) {
				const tokenNum = seenAuthHeaders.length === 0 ? 'fresh-tok-1' : 'fresh-tok-2';
				return makeTokenResponse({ access_token: tokenNum, refresh_token: 'ref-2' });
			}

			const auth = req.headers.get('authorization')!;
			seenAuthHeaders.push(auth);

			if (auth === 'DPoP fresh-tok-1') {
				return makeInvalidTokenResponse();
			}

			return Response.json({ ok: true });
		});

		const res = await agent.handle('/xrpc/com.example.test');
		expect(res.status).toBe(200);
		expect(seenAuthHeaders).toEqual(['DPoP fresh-tok-1', 'DPoP fresh-tok-2']);
		expect(agent.session.token.access).toBe('fresh-tok-2');

		// also handles Bearer invalid_token and stops after a single retry even if retry also 401s
		let tokenCalls = 0;
		env.mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			if (req.url === `${TEST_ISSUER}/oauth/token`) {
				tokenCalls++;
				return makeTokenResponse({ access_token: 'fresh-tok-3', refresh_token: 'ref-3' });
			}
			return makeInvalidTokenResponse({ scheme: 'Bearer' });
		});

		const stillUnauthorized = await agent.handle('/xrpc/com.example.test');
		expect(stillUnauthorized.status).toBe(401);
		expect(tokenCalls).toBe(1);
	});

	it('coalesces concurrent 401 invalid_token retries into a single token refresh', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		let refreshCalls = 0;
		env.mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			if (req.url === `${TEST_ISSUER}/oauth/token`) {
				refreshCalls++;
				// keep refreshing until the other request wants to as well
				await env.lockManager.waitForRequests(2);
				return makeTokenResponse({ access_token: 'tok-2', refresh_token: 'ref-2' });
			}

			if (req.headers.get('authorization') === 'DPoP tok-1') {
				return makeInvalidTokenResponse();
			}

			return Response.json({ ok: true });
		});

		const [r1, r2] = await Promise.all([
			agent.handle('/xrpc/com.example.one'),
			agent.handle('/xrpc/com.example.two'),
		]);

		expect(r1.status).toBe(200);
		expect(r2.status).toBe(200);
		expect(refreshCalls).toBe(1);
	});

	it('does not refresh on non-invalid_token 401 responses', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		env.mockFetch.mockResolvedValueOnce(
			new Response(null, {
				status: 401,
				headers: { 'www-authenticate': 'DPoP error="insufficient_scope"' },
			}),
		);

		const res = await agent.handle('/xrpc/com.example.test');
		expect(res.status).toBe(401);
		expect(env.mockFetch).toHaveBeenCalledTimes(1);
	});

	it('returns the original readable 401 response when the session cannot be refreshed', async () => {
		const session = await makeSession({ access: 'tok-1', refresh: undefined });
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		env.mockFetch.mockResolvedValueOnce(
			makeInvalidTokenResponse({ body: JSON.stringify({ error: 'ExpiredToken' }) }),
		);

		const res = await agent.handle('/xrpc/com.example.test');
		expect(res.status).toBe(401);
		await expect(res.json()).resolves.toEqual({ error: 'ExpiredToken' });
	});

	it('throws instead of returning the 401 when a refresh fails without invalidating the session', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		const refresh = vi.fn<() => Promise<Response>>();
		env.mockFetch.mockImplementation(async (input) => {
			if (asRequest(input).url === `${TEST_ISSUER}/oauth/token`) {
				return refresh();
			}
			return makeInvalidTokenResponse({ body: '{}' });
		});

		refresh.mockResolvedValueOnce(Response.json({ error: 'server_error' }, { status: 500 }));
		await expect(agent.handle('/xrpc/com.example.test')).rejects.toThrow(OAuthResponseError);

		refresh.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await expect(agent.handle('/xrpc/com.example.test')).rejects.toThrow('Failed to fetch');

		expect(getStoredSession(TEST_DID)?.token.access).toBe('tok-1');
	});

	it('throws the abort reason when aborted while waiting to refresh a rejected token', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		const release = Promise.withResolvers<void>();
		const holder = env.lockManager.request(`${env.storagePrefix}:${TEST_DID}`, () => release.promise);

		env.mockFetch.mockResolvedValueOnce(makeInvalidTokenResponse({ body: '{}' }));

		const controller = new AbortController();
		const pending = agent.handle('/xrpc/com.example.test', { signal: controller.signal });
		// the holder is the first request, wait for the agent to queue behind it
		await env.lockManager.waitForRequests(2);
		controller.abort(new Error('cancelled'));

		await expect(pending).rejects.toThrow('cancelled');
		release.resolve();
		await holder;
	});

	it('refreshes the session but skips retrying a consumed ReadableStream body on 401 invalid_token', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		let pdsCalls = 0;
		env.mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			if (req.url === `${TEST_ISSUER}/oauth/token`) {
				return makeTokenResponse({ access_token: 'tok-2', refresh_token: 'ref-2' });
			}
			pdsCalls++;
			return makeInvalidTokenResponse();
		});

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encodeUtf8('blob-data'));
				controller.close();
			},
		});

		const res = await agent.handle('/xrpc/com.atproto.repo.uploadBlob', {
			method: 'POST',
			body: stream,
			// @ts-expect-error -- Node fetch requires duplex for ReadableStream bodies
			duplex: 'half',
		});

		expect(res.status).toBe(401);
		expect(pdsCalls).toBe(1);
		expect(agent.session.token.access).toBe('tok-2');
	});

	it('rebuilds DPoP signer and updates target PDS URL when adopting a reauthorized session', async () => {
		const initial = await makeSession({ access: 'tok-old' });
		storeSession(TEST_DID, initial);
		const agent = new OAuthUserAgent(initial);

		const newPds = 'https://migrated-pds.example.com';
		const reauthorized = await makeSession({ access: 'tok-new' }, { aud: newPds });
		storeSession(TEST_DID, reauthorized);

		let seenUrl: string | undefined;
		let seenJwkX: string | undefined;
		env.mockFetch.mockImplementationOnce(async (input) => {
			const req = asRequest(input);
			seenUrl = req.url;
			seenJwkX = decodeJwtSegment(req.headers.get('dpop')!.split('.')[0]!).jwk.x;
			return Response.json({ ok: true });
		});

		const res = await agent.handle('/xrpc/com.example.test');
		expect(res.status).toBe(200);
		expect(seenUrl).toBe(`${newPds}/xrpc/com.example.test`);
		expect(seenJwkX).toBe(reauthorized.dpopKey.x);
		expect(seenJwkX).not.toBe(initial.dpopKey.x);
	});

	it.each(['https://other.example.com/blob', '//other.example.com/blob'])(
		'keeps credentials from the other origin in %s',
		async (url) => {
			const session = await makeSession({ access: 'tok-1' });
			storeSession(TEST_DID, session);
			env.mockFetch.mockResolvedValueOnce(new Response('ok'));

			const res = await new OAuthUserAgent(session).handle(url, { headers: { 'x-custom': '1' } });

			expect(res.status).toBe(200);
			const request = new Request(...env.mockFetch.mock.calls[0]!);
			expect(request.url).toBe('https://other.example.com/blob');
			expect([...request.headers.keys()]).toEqual(['x-custom']);
		},
	);

	it('keeps the new token from the previous PDS after the account has moved', async () => {
		const session = await makeSession({ access: 'tok-1' });
		storeSession(TEST_DID, session);

		env.mockFetch.mockImplementationOnce(async () => {
			const moved = await makeSession({ access: 'tok-2' }, { aud: 'https://new-pds.example.com' });
			storeSession(TEST_DID, moved);
			return makeInvalidTokenResponse();
		});
		env.mockFetch.mockResolvedValueOnce(new Response('ok'));

		await new OAuthUserAgent(session).handle(`${TEST_PDS}/xrpc/com.example.test`);

		const retried = new Request(...env.mockFetch.mock.calls[1]!);
		expect(retried.url).toBe(`${TEST_PDS}/xrpc/com.example.test`);
		expect(retried.headers.has('authorization')).toBe(false);
		expect(retried.headers.has('dpop')).toBe(false);
	});

	it('forwards AbortSignal from init to getSession', async () => {
		const session = await makeSession();
		storeSession(TEST_DID, session);
		const agent = new OAuthUserAgent(session);

		const controller = new AbortController();
		controller.abort(new Error('cancelled'));

		await expect(agent.handle('/xrpc/com.example.test', { signal: controller.signal })).rejects.toThrow(
			'cancelled',
		);
		expect(env.mockFetch).not.toHaveBeenCalled();
	});
});
