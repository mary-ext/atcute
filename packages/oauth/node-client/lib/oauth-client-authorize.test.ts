import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	ACCOUNT,
	CLIENT_ID,
	FakeOAuthServer,
	ISSUER,
	PDS_URL,
	REDIRECT_URI,
	TEST_DID,
	createTestClient,
} from './_test-util/harness.ts';
import { OAuthClient } from './oauth-client.ts';
import { MemoryStore } from './utils/memory-store.ts';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const createLoopbackClient = (allowHttp: boolean | undefined) => {
	return createTestClient({
		server: new FakeOAuthServer({ issuer: 'http://localhost:2584', pds: 'http://localhost:2583' }),
		publicMetadata: { redirect_uris: ['http://127.0.0.1:8080/callback'], scope: 'atproto' },
		allowHttp,
	});
};

describe('authorization request', () => {
	it('pushes the request and points the user at the authorization endpoint', async () => {
		const { oauth, server, states } = await createTestClient();

		const { url, stateId } = await oauth.authorize({ target: ACCOUNT, state: { from: '/home' } });

		expect(url.origin + url.pathname).toBe(`${ISSUER}/oauth/authorize`);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: CLIENT_ID,
			request_uri: `urn:ietf:params:oauth:request_uri:${stateId}`,
		});

		expect(Object.fromEntries(server.parRequests[0]!)).toMatchObject({
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT_URI,
			response_type: 'code',
			response_mode: 'query',
			scope: 'atproto',
			state: stateId,
			code_challenge_method: 'S256',
			login_hint: 'alice.example.com',
		});
		expect(states.get(stateId)).toMatchObject({
			issuer: ISSUER,
			sub: TEST_DID,
			userState: { from: '/home' },
		});
	});

	it('forwards the optional OIDC and RAR parameters', async () => {
		const { oauth, server } = await createTestClient();

		await oauth.authorize({
			target: ACCOUNT,
			display: 'popup',
			uiLocales: 'ja-JP en-US',
			maxAge: 300,
			authorizationDetails: [{ type: 'custom_resource', actions: ['read'] }],
		});

		const params = Object.fromEntries(server.parRequests[0]!);
		expect(params).toMatchObject({ display: 'popup', ui_locales: 'ja-JP en-US', max_age: '300' });
		expect(JSON.parse(params.authorization_details!)).toEqual([
			{ type: 'custom_resource', actions: ['read'] },
		]);
	});

	it.each([-1, 1.5, NaN])('rejects a maxAge of %s', async (maxAge) => {
		const { oauth, server } = await createTestClient();

		await expect(oauth.authorize({ target: ACCOUNT, maxAge })).rejects.toThrow(RangeError);
		expect(server.requests).toEqual([]);
	});

	it('hints the DID when the handle is invalid', async () => {
		const { oauth, server } = await createTestClient();
		server.identity = { ...server.identity, handle: 'handle.invalid' };

		await oauth.authorize({ target: ACCOUNT });

		expect(server.parRequests[0]!.get('login_hint')).toBe(TEST_DID);
	});

	it('stores no state when the pushed request fails', async () => {
		const { oauth, server, states } = await createTestClient();
		const setState = vi.spyOn(states, 'set');
		server.onPar = () =>
			Response.json({ error: 'invalid_request', error_description: 'par failed' }, { status: 400 });

		await expect(oauth.authorize({ target: ACCOUNT })).rejects.toThrow('par failed');
		expect(setState).not.toHaveBeenCalled();
	});

	it('expires state after stateTtl', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { oauth, states } = await createTestClient({ stateTtl: 60_000 });

		const { stateId } = await oauth.authorize({ target: ACCOUNT });

		expect(states.get(stateId)?.expiresAt).toBe(Date.now() + 60_000);
	});

	it.each([0, -1, Infinity, NaN])('refuses a stateTtl of %s', async (stateTtl) => {
		await expect(createTestClient({ stateTtl })).rejects.toThrow(RangeError);
	});

	it('works without the metadata caches', async () => {
		const cache = new MemoryStore<string, never>();
		vi.spyOn(cache, 'get').mockImplementation(() => {
			throw new Error('cache read down');
		});
		vi.spyOn(cache, 'set').mockImplementation(() => {
			throw new Error('cache write down');
		});
		const { oauth } = await createTestClient({ caches: { asMetadata: cache, prMetadata: cache } });

		const { url } = await oauth.authorize({ target: ACCOUNT });
		expect(url.origin).toBe(ISSUER);
	});
});

describe('scope', () => {
	it('defaults to the client metadata scope, and accepts a subset of it', async () => {
		const { oauth, server } = await createTestClient({ scope: 'atproto transition:generic' });

		await oauth.authorize({ target: ACCOUNT });
		await oauth.authorize({ target: ACCOUNT, scope: ' atproto ' });

		expect(server.parRequests.map((params) => params.get('scope'))).toEqual([
			'atproto transition:generic',
			'atproto',
		]);
	});

	it.each([
		['beyond the client metadata', 'atproto transition:email', `not within client metadata's scope`],
		['with duplicates', 'atproto atproto', 'duplicate "atproto" scope'],
	])('rejects a scope %s', async (_name, scope, message) => {
		const { oauth, server } = await createTestClient();

		await expect(oauth.authorize({ target: ACCOUNT, scope })).rejects.toThrow(message);
		expect(server.requests).toEqual([]);
	});
});

describe('prompt', () => {
	it.each([
		['a single value when the server lists none', undefined, 'login', 'login'],
		['the first value when the server lists none', undefined, ['create', 'login'], 'create'],
		['the first value the server supports', ['login', 'consent'], ['create', 'consent', 'login'], 'consent'],
		['nothing for an empty list', ['login'], [], null],
	] as const)('sends %s', async (_name, supported, prompt, expected) => {
		const { oauth, server } = await createTestClient();
		server.asMetadata.prompt_values_supported = supported && [...supported];

		await oauth.authorize({ target: ACCOUNT, prompt });

		expect(server.parRequests[0]!.get('prompt')).toBe(expected);
	});

	it('rejects when the server supports none of the values', async () => {
		const { oauth, server } = await createTestClient();
		server.asMetadata.prompt_values_supported = ['login'];

		await expect(oauth.authorize({ target: ACCOUNT, prompt: ['create'] })).rejects.toThrow(
			'prompt not supported by server',
		);
	});
});

describe('service target', () => {
	it('resolves the authorization server through the PDS, leaving the account open', async () => {
		const { oauth, server, states } = await createTestClient();

		const { stateId } = await oauth.authorize({ target: { type: 'pds', serviceUrl: PDS_URL } });

		expect(server.parRequests[0]!.has('login_hint')).toBe(false);
		expect(states.get(stateId)?.sub).toBeUndefined();

		// nothing was expected of the account, so any may sign in
		const { session } = await oauth.callback(server.approve(stateId));
		expect(session.did).toBe(TEST_DID);
	});

	it('falls back to treating the URL as the authorization server itself', async () => {
		const { oauth, server } = await createTestClient();
		server.onForeign = () => new Response(null, { status: 404 });

		const { url } = await oauth.authorize({ target: { type: 'pds', serviceUrl: ISSUER } });
		expect(url.origin).toBe(ISSUER);
	});

	it('reports the protected resource failure when the fallback fails too', async () => {
		const { oauth, server } = await createTestClient();
		server.onForeign = () => new Response(null, { status: 404 });

		await expect(
			oauth.authorize({ target: { type: 'pds', serviceUrl: 'https://neither.example.com' } }),
		).rejects.toThrow('failed to resolve protected resource metadata');
	});

	it('requires the PDS to be among the protected resources the server lists', async () => {
		const { oauth, server } = await createTestClient();

		server.asMetadata.protected_resources = ['https://other-pds.example.com'];
		await expect(oauth.authorize({ target: ACCOUNT })).rejects.toThrow('not listed in AS');
	});
});

describe('allowHttp', () => {
	it('allows loopback http servers when enabled', async () => {
		const { oauth } = await createLoopbackClient(true);

		const { url } = await oauth.authorize({ target: ACCOUNT });
		expect(url.origin).toBe('http://localhost:2584');
	});

	it('rejects loopback http servers by default', async () => {
		const { oauth, server } = await createLoopbackClient(undefined);

		await expect(oauth.authorize({ target: ACCOUNT })).rejects.toThrow(
			'failed to resolve protected resource metadata',
		);
		expect(server.requests).toEqual([]);
	});
});

describe('loopback redirect_uri', () => {
	it.each([
		['http://127.0.0.1/callback', 'http://127.0.0.1:43210/callback'],
		['http://[::1]/callback', 'http://[::1]:54321/callback'],
	])('allows any port when %s is registered without one', async (registered, redirectUri) => {
		const { server, login } = await createTestClient({
			publicMetadata: { redirect_uris: [registered], scope: 'atproto' },
		});

		await login({ redirectUri });

		expect(server.parRequests[0]!.get('redirect_uri')).toBe(redirectUri);
		expect(server.tokenRequests[0]!.get('redirect_uri')).toBe(redirectUri);
	});

	it.each([
		['a different path', 'http://127.0.0.1/callback', 'http://127.0.0.1:43210/other'],
		['an extra query', 'http://127.0.0.1/callback', 'http://127.0.0.1:43210/callback?foo=1'],
		['a different host', 'http://127.0.0.1/callback', 'http://[::1]:43210/callback'],
		[
			'a different port than the registered one',
			'http://127.0.0.1:8080/callback',
			'http://127.0.0.1:9090/callback',
		],
		['an invalid URL', 'http://127.0.0.1/callback', 'not a url'],
	])('rejects %s', async (_name, registered, redirectUri) => {
		const { oauth } = await createTestClient({
			publicMetadata: { redirect_uris: [registered], scope: 'atproto' },
		});

		await expect(oauth.authorize({ target: ACCOUNT, redirectUri })).rejects.toThrow(
			'specified redirect_uri not in client metadata',
		);
	});
});

describe('OAuthClient.fetchMetadata()', () => {
	const document = {
		client_id: CLIENT_ID,
		redirect_uris: [REDIRECT_URI],
		scope: 'atproto',
		token_endpoint_auth_method: 'none',
		dpop_bound_access_tokens: true,
	};

	it('fetches and validates a client metadata document', async () => {
		const metadata = await OAuthClient.fetchMetadata({
			clientId: CLIENT_ID,
			fetch: async () => Response.json(document),
		});

		expect(metadata).toMatchObject({ client_id: CLIENT_ID, redirect_uris: [REDIRECT_URI] });
	});

	it.each([
		[
			'a client_id that is not discoverable',
			'http://localhost',
			() => Response.json(document),
			'invalid discoverable client_id',
		],
		['a failed response', CLIENT_ID, () => new Response(null, { status: 404 }), 'unexpected status 404'],
		[
			'a document for another client',
			CLIENT_ID,
			() => Response.json({ ...document, client_id: 'https://other.example.com/client.json' }),
			'client_id mismatch',
		],
	])('rejects %s', async (_name, clientId, respond, message) => {
		await expect(OAuthClient.fetchMetadata({ clientId, fetch: async () => respond() })).rejects.toMatchObject(
			{
				name: 'OAuthResolverError',
				message: expect.stringContaining(message),
			},
		);
	});
});
