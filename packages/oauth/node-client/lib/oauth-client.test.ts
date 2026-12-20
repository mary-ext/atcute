import type { ActorResolver } from '@atcute/identity-resolver';
import type { Did } from '@atcute/lexicons';
import { generateClientAssertionKey } from '@atcute/oauth-crypto';
import type {
	AtprotoAuthorizationServerMetadata,
	AtprotoProtectedResourceMetadata,
} from '@atcute/oauth-types';

import { assert, describe, expect, it, vi } from 'vitest';

import {
	AuthMethodUnsatisfiableError,
	OAuthCallbackError,
	OAuthResolverError,
	OAuthResponseError,
	TokenInvalidError,
	TokenRefreshError,
	TokenRevokedError,
	isSessionInvalidError,
} from './errors.ts';
import { OAuthClient, type SessionIdGenerator } from './oauth-client.ts';
import type { SessionEvent } from './session-getter.ts';
import type { StoredSession } from './types/sessions.ts';
import type { StoredState } from './types/states.ts';
import { MemoryStore } from './utils/memory-store.ts';

const TEST_DID: Did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';
const PDS_URL = 'https://pds.example.com';
const ISSUER = 'https://auth.example.com';

const createAsMetadata = (): AtprotoAuthorizationServerMetadata => ({
	issuer: ISSUER,
	authorization_endpoint: `${ISSUER}/oauth/authorize`,
	token_endpoint: `${ISSUER}/oauth/token`,
	pushed_authorization_request_endpoint: `${ISSUER}/oauth/par`,
	revocation_endpoint: `${ISSUER}/oauth/revoke`,
	dpop_signing_alg_values_supported: ['ES256'],
	scopes_supported: ['atproto'],
	response_types_supported: ['code'],
	grant_types_supported: ['authorization_code', 'refresh_token'],
	code_challenge_methods_supported: ['S256'],
	token_endpoint_auth_methods_supported: ['private_key_jwt'],
	token_endpoint_auth_signing_alg_values_supported: ['ES256'],
	authorization_response_iss_parameter_supported: true,
	require_pushed_authorization_requests: true,
	client_id_metadata_document_supported: true,
});

const createPrMetadata = (): AtprotoProtectedResourceMetadata => ({
	resource: PDS_URL,
	authorization_servers: [ISSUER],
	scopes_supported: ['atproto'],
	bearer_methods_supported: ['header'],
});

const jsonResponse = (status: number, body?: unknown): Response => {
	return new Response(body !== undefined ? JSON.stringify(body) : null, {
		status,
		headers: { 'Content-Type': 'application/json' },
	});
};

interface MockServerOptions {
	createSessionId?: SessionIdGenerator;
	loopbackRedirectUris?: string[];
	onParRequest?: (params: URLSearchParams) => void;
	onTokenRequest?: (params: URLSearchParams) => Response | void | Promise<Response | void>;
	onRevokeRequest?: (params: URLSearchParams) => Response | Promise<Response>;
	onResourceRequest?: (url: string, request: Request) => Response | Promise<Response>;
}

const createTestClient = async (serverOptions: MockServerOptions = {}) => {
	const isLoopback = serverOptions.loopbackRedirectUris !== undefined;
	const key = isLoopback ? undefined : await generateClientAssertionKey('main', 'ES256');
	const sessions = new MemoryStore<string, StoredSession>({});
	const states = new MemoryStore<string, StoredState>({});

	const revokedTokens: string[] = [];
	let tokenSeq = 0;

	const actorResolver: ActorResolver = {
		resolve: vi.fn<ActorResolver['resolve']>(async () => ({
			did: TEST_DID,
			handle: 'alice.example.com',
			pds: PDS_URL,
		})),
	};

	const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);

		if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
			return jsonResponse(200, createPrMetadata());
		}

		if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
			return jsonResponse(
				200,
				isLoopback
					? { ...createAsMetadata(), token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] }
					: createAsMetadata(),
			);
		}

		if (url === `${ISSUER}/oauth/par`) {
			if (serverOptions.onParRequest) {
				const body = input instanceof Request ? await input.clone().text() : '';
				serverOptions.onParRequest(new URLSearchParams(body));
			}

			return jsonResponse(200, {
				request_uri: 'urn:ietf:params:oauth:request_uri:req-1',
				expires_in: 60,
			});
		}

		if (url === `${ISSUER}/oauth/token`) {
			const body = input instanceof Request ? await input.clone().text() : '';
			const params = new URLSearchParams(body);

			if (serverOptions.onTokenRequest) {
				const response = await serverOptions.onTokenRequest(params);
				if (response) {
					return response;
				}
			}

			tokenSeq += 1;
			return jsonResponse(200, {
				access_token: `access-${tokenSeq}`,
				refresh_token: `refresh-${tokenSeq}`,
				token_type: 'DPoP',
				expires_in: 3600,
				scope: 'atproto',
				sub: TEST_DID,
			});
		}

		if (url === `${ISSUER}/oauth/revoke`) {
			const body = input instanceof Request ? await input.clone().text() : '';
			const params = new URLSearchParams(body);
			const token = params.get('token');
			if (token) {
				revokedTokens.push(token);
			}

			if (serverOptions.onRevokeRequest) {
				return serverOptions.onRevokeRequest(params);
			}

			return jsonResponse(200);
		}

		if (url.startsWith(`${PDS_URL}/`) && serverOptions.onResourceRequest && input instanceof Request) {
			return serverOptions.onResourceRequest(url, input);
		}

		throw new Error(`unexpected fetch to ${url}`);
	});

	const oauth = isLoopback
		? new OAuthClient({
				metadata: {
					redirect_uris: serverOptions.loopbackRedirectUris!,
					scope: 'atproto',
				},
				actorResolver,
				stores: { sessions, states },
				createSessionId: serverOptions.createSessionId,
				fetch: mockFetch,
			})
		: new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key!],
				actorResolver,
				stores: { sessions, states },
				createSessionId: serverOptions.createSessionId,
				fetch: mockFetch,
			});

	const completeLogin = async (userState?: unknown) => {
		const { stateId } = await oauth.authorize({
			target: { type: 'account', identifier: TEST_DID },
			state: userState,
		});

		const params = new URLSearchParams({
			code: `code-${stateId}`,
			state: stateId,
			iss: ISSUER,
		});

		return oauth.callback(params);
	};

	return { oauth, sessions, states, revokedTokens, completeLogin };
};

describe('OAuthClient', () => {
	it('should default sessionId to sub for backward-compatible single-session usage', async () => {
		const { oauth, sessions, revokedTokens, completeLogin } = await createTestClient();

		const { session } = await completeLogin();

		expect(session.did).toBe(TEST_DID);
		expect(session.sub).toBe(TEST_DID);
		expect(session.sessionId).toBe(TEST_DID);
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-1');

		const restored = await oauth.restore(TEST_DID);
		expect(restored.did).toBe(TEST_DID);
		expect(restored.sessionId).toBe(TEST_DID);

		await oauth.revoke(TEST_DID);
		expect(sessions.get(TEST_DID)).toBeUndefined();
		expect(revokedTokens).toEqual(['refresh-1']);
	});

	it('should store and manage multiple independent sessions for the same DID', async () => {
		let seq = 0;
		const { oauth, sessions, revokedTokens, completeLogin } = await createTestClient({
			createSessionId: () => `sid-${++seq}`,
		});

		const events: SessionEvent[] = [];
		oauth.addEventListener((event) => {
			events.push(event);
		});

		const { session: first } = await completeLogin();
		const { session: second } = await completeLogin();

		expect(first.did).toBe(TEST_DID);
		expect(first.sessionId).toBe('sid-1');
		expect(second.did).toBe(TEST_DID);
		expect(second.sessionId).toBe('sid-2');

		expect(sessions.get('sid-1')?.tokenSet.access_token).toBe('access-1');
		expect(sessions.get('sid-2')?.tokenSet.access_token).toBe('access-2');

		const restored1 = await oauth.restore('sid-1');
		const restored2 = await oauth.restore('sid-2');
		expect(restored1.sessionId).toBe('sid-1');
		expect(restored2.sessionId).toBe('sid-2');
		expect((await restored1.getTokenInfo()).sub).toBe(TEST_DID);
		expect((await restored2.getTokenInfo()).sub).toBe(TEST_DID);

		await oauth.revoke('sid-1');

		expect(revokedTokens).toEqual(['refresh-1']);
		expect(sessions.get('sid-1')).toBeUndefined();
		expect(sessions.get('sid-2')).toBeDefined();

		const deletedEvent = events.find((e) => e.type === 'deleted');
		assert(deletedEvent?.type === 'deleted');
		expect(deletedEvent).toMatchObject({
			type: 'deleted',
			sub: TEST_DID,
			sessionId: 'sid-1',
		});
		assert(deletedEvent.cause instanceof TokenRevokedError);
		expect(deletedEvent.cause.sessionId).toBe('sid-1');

		// second session remains usable
		const stillRestorable = await oauth.restore('sid-2');
		expect(stillRestorable.did).toBe(TEST_DID);
		expect(stillRestorable.sessionId).toBe('sid-2');
	});

	it('should pass verified sub and user state to createSessionId', async () => {
		const { oauth, sessions, completeLogin } = await createTestClient({
			createSessionId: async ({ sub, state }) => {
				assert(typeof state === 'object' && state !== null && 'deviceId' in state);
				assert(typeof state.deviceId === 'string');
				return `${sub}:${state.deviceId}`;
			},
		});

		const { session } = await completeLogin({ deviceId: 'browser-a' });

		const expectedKey = `${TEST_DID}:browser-a`;
		expect(session.did).toBe(TEST_DID);
		expect(session.sessionId).toBe(expectedKey);
		expect(sessions.get(expectedKey)).toBeDefined();

		const restored = await oauth.restore(expectedKey);
		expect(restored.did).toBe(TEST_DID);
		expect(restored.sessionId).toBe(expectedKey);
	});

	it('should revoke the new token and skip storing if createSessionId returns empty or throws', async () => {
		const emptyClient = await createTestClient({
			createSessionId: () => '',
		});

		await expect(emptyClient.completeLogin()).rejects.toThrow('sessionId must not be empty');
		expect(emptyClient.revokedTokens).toEqual(['refresh-1']);
		expect(emptyClient.sessions.get('')).toBeUndefined();
		expect(emptyClient.sessions.get(TEST_DID)).toBeUndefined();

		const throwingClient = await createTestClient({
			createSessionId: () => {
				throw new Error('generator failed');
			},
		});

		await expect(throwingClient.completeLogin()).rejects.toThrow('generator failed');
		expect(throwingClient.revokedTokens).toEqual(['refresh-1']);
		expect(throwingClient.sessions.get(TEST_DID)).toBeUndefined();
	});

	it('should best-effort revoke superseded grant when overwriting an existing sessionId', async () => {
		let shouldFailRevoke = false;
		const { sessions, revokedTokens, completeLogin } = await createTestClient({
			createSessionId: () => 'sid-shared',
			onRevokeRequest() {
				if (shouldFailRevoke) {
					return jsonResponse(500, { error: 'server_error' });
				}
				return jsonResponse(200);
			},
		});

		await completeLogin();
		expect(sessions.get('sid-shared')?.tokenSet.refresh_token).toBe('refresh-1');

		await completeLogin();
		expect(sessions.get('sid-shared')?.tokenSet.refresh_token).toBe('refresh-2');
		expect(revokedTokens).toEqual(['refresh-1']);

		// revocation failure for superseded grant must not fail login
		shouldFailRevoke = true;
		const { session: third } = await completeLogin();
		expect(third.sessionId).toBe('sid-shared');
		expect(sessions.get('sid-shared')?.tokenSet.refresh_token).toBe('refresh-3');
		expect(revokedTokens).toEqual(['refresh-1', 'refresh-2']);
	});

	it('should refresh only the targeted sessionId and emit updated event with sessionId', async () => {
		let seq = 0;
		const { oauth, sessions, completeLogin } = await createTestClient({
			createSessionId: () => `sid-${++seq}`,
		});

		await completeLogin();
		await completeLogin();

		// mark sid-1 stale
		const stored1 = sessions.get('sid-1')!;
		sessions.set('sid-1', {
			...stored1,
			tokenSet: { ...stored1.tokenSet, expires_at: Date.now() - 1_000 },
		});

		const events: SessionEvent[] = [];
		oauth.addEventListener((event) => {
			events.push(event);
		});

		const refreshed = await oauth.restore('sid-1');
		const info = await refreshed.getTokenInfo('auto');
		expect(info.sub).toBe(TEST_DID);
		expect(sessions.get('sid-1')?.tokenSet.access_token).toBe('access-3');
		expect(sessions.get('sid-2')?.tokenSet.access_token).toBe('access-2');

		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: 'updated',
			sub: TEST_DID,
			sessionId: 'sid-1',
		});
	});

	it('should throw TokenRefreshError with sessionId and not emit deleted on store miss', async () => {
		const { oauth } = await createTestClient();

		const events: SessionEvent[] = [];
		oauth.addEventListener((event) => {
			events.push(event);
		});

		let caught: unknown;
		try {
			await oauth.restore('missing-id');
		} catch (err) {
			caught = err;
		}

		assert(caught instanceof TokenRefreshError);
		expect(caught.sessionId).toBe('missing-id');
		expect(events).toEqual([]);
	});

	it('should revoke only the signed-out sessionId via session.signOut()', async () => {
		let seq = 0;
		const { oauth, sessions, revokedTokens, completeLogin } = await createTestClient({
			createSessionId: () => `sid-${++seq}`,
		});

		const { session: first } = await completeLogin();
		await completeLogin();

		await first.signOut();

		expect(revokedTokens).toEqual(['refresh-1']);
		expect(sessions.get('sid-1')).toBeUndefined();
		expect(sessions.get('sid-2')).toBeDefined();

		const second = await oauth.restore('sid-2');
		expect(second.sessionId).toBe('sid-2');
	});

	it('should delete only the failing sessionId on 401 invalid_token after refresh', async () => {
		let seq = 0;
		const { oauth, sessions, completeLogin } = await createTestClient({
			createSessionId: () => `sid-${++seq}`,
			onResourceRequest() {
				return new Response(null, {
					status: 401,
					headers: {
						'WWW-Authenticate': 'DPoP error="invalid_token"',
					},
				});
			},
		});

		const { session: first } = await completeLogin();
		await completeLogin();

		const events: SessionEvent[] = [];
		oauth.addEventListener((event) => {
			events.push(event);
		});

		const res = await first.handle('/xrpc/com.atproto.server.getSession');
		expect(res.status).toBe(401);
		expect(sessions.get('sid-1')).toBeUndefined();
		expect(sessions.get('sid-2')).toBeDefined();

		const deleted = events.find((e) => e.type === 'deleted');
		assert(deleted?.type === 'deleted');
		expect(deleted).toMatchObject({
			type: 'deleted',
			sub: TEST_DID,
			sessionId: 'sid-1',
		});
		assert(deleted.cause instanceof TokenInvalidError);
		expect(deleted.cause.sessionId).toBe('sid-1');
	});

	describe('allowHttp', () => {
		const pdsUrl = 'http://localhost:2583';
		const issuer = 'http://localhost:2584';

		const createLoopbackClient = (allowHttp: boolean | undefined) => {
			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);

				switch (url) {
					case `${pdsUrl}/.well-known/oauth-protected-resource`: {
						return jsonResponse(200, {
							...createPrMetadata(),
							resource: pdsUrl,
							authorization_servers: [issuer],
						});
					}
					case `${issuer}/.well-known/oauth-authorization-server`: {
						return jsonResponse(200, {
							...createAsMetadata(),
							issuer: issuer,
							authorization_endpoint: `${issuer}/oauth/authorize`,
							token_endpoint: `${issuer}/oauth/token`,
							pushed_authorization_request_endpoint: `${issuer}/oauth/par`,
							revocation_endpoint: `${issuer}/oauth/revoke`,
							token_endpoint_auth_methods_supported: ['none'],
						});
					}
					case `${issuer}/oauth/par`: {
						return jsonResponse(201, {
							request_uri: 'urn:ietf:params:oauth:request_uri:req-1',
							expires_in: 60,
						});
					}
				}

				throw new Error(`unexpected fetch to ${url}`);
			});

			const oauth = new OAuthClient({
				metadata: {
					redirect_uris: ['http://127.0.0.1:8080/callback'],
					scope: 'atproto',
				},
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.test', pds: pdsUrl }),
				},
				stores: {
					sessions: new MemoryStore<string, StoredSession>({}),
					states: new MemoryStore<string, StoredState>({}),
				},
				allowHttp,
				fetch: mockFetch,
			});

			return { oauth, mockFetch };
		};

		it('should authorize against loopback http servers when enabled', async () => {
			const { oauth } = createLoopbackClient(true);

			const { url } = await oauth.authorize({ target: { type: 'account', identifier: TEST_DID } });
			expect(url.origin).toBe(issuer);
		});

		it('should reject loopback http servers by default', async () => {
			const { oauth, mockFetch } = createLoopbackClient(undefined);

			await expect(oauth.authorize({ target: { type: 'account', identifier: TEST_DID } })).rejects.toThrow(
				'failed to resolve protected resource metadata',
			);
			expect(mockFetch).not.toHaveBeenCalled();
		});
	});

	describe('loopback redirect_uri matching', () => {
		it('should allow ephemeral ports when registered loopback redirect_uri is portless', async () => {
			const parRedirectUris: string[] = [];
			const tokenRedirectUris: string[] = [];
			const { oauth } = await createTestClient({
				loopbackRedirectUris: ['http://127.0.0.1/callback', 'http://[::1]/callback'],
				onParRequest(params) {
					const uri = params.get('redirect_uri');
					if (uri) {
						parRedirectUris.push(uri);
					}
				},
				onTokenRequest(params) {
					const uri = params.get('redirect_uri');
					if (uri) {
						tokenRedirectUris.push(uri);
					}
				},
			});

			const { stateId } = await oauth.authorize({
				target: { type: 'account', identifier: TEST_DID },
				redirectUri: 'http://127.0.0.1:43210/callback',
			});

			expect(parRedirectUris).toEqual(['http://127.0.0.1:43210/callback']);

			await oauth.callback(new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }));
			expect(tokenRedirectUris).toEqual(['http://127.0.0.1:43210/callback']);

			await oauth.authorize({
				target: { type: 'account', identifier: TEST_DID },
				redirectUri: 'http://[::1]:54321/callback',
			});
			expect(parRedirectUris).toEqual(['http://127.0.0.1:43210/callback', 'http://[::1]:54321/callback']);
		});

		it('should reject mismatched host, path, query, or port when registered URI specifies a port', async () => {
			const { oauth: portless } = await createTestClient({
				loopbackRedirectUris: ['http://127.0.0.1/callback'],
			});

			await expect(
				portless.authorize({
					target: { type: 'account', identifier: TEST_DID },
					redirectUri: 'http://127.0.0.1:43210/other',
				}),
			).rejects.toThrow('specified redirect_uri not in client metadata');

			await expect(
				portless.authorize({
					target: { type: 'account', identifier: TEST_DID },
					redirectUri: 'http://127.0.0.1:43210/callback?foo=1',
				}),
			).rejects.toThrow('specified redirect_uri not in client metadata');

			await expect(
				portless.authorize({
					target: { type: 'account', identifier: TEST_DID },
					redirectUri: 'http://[::1]:43210/callback',
				}),
			).rejects.toThrow('specified redirect_uri not in client metadata');

			await expect(
				portless.authorize({
					target: { type: 'account', identifier: TEST_DID },
					redirectUri: 'not a url',
				}),
			).rejects.toThrow('specified redirect_uri not in client metadata');

			const { oauth: pinned } = await createTestClient({
				loopbackRedirectUris: ['http://127.0.0.1:8080/callback'],
			});

			await expect(
				pinned.authorize({
					target: { type: 'account', identifier: TEST_DID },
					redirectUri: 'http://127.0.0.1:9090/callback',
				}),
			).rejects.toThrow('specified redirect_uri not in client metadata');
		});
	});

	describe('state lifecycle and callback validation', () => {
		it('should reject expired stored state on callback and delete it', async () => {
			const { oauth, states } = await createTestClient();
			const { stateId } = await oauth.authorize({
				target: { type: 'account', identifier: TEST_DID },
			});

			const stored = states.get(stateId)!;
			states.set(stateId, { ...stored, expiresAt: Date.now() - 1_000 });

			await expect(
				oauth.callback(new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER })),
			).rejects.toThrow(OAuthCallbackError);
			expect(states.get(stateId)).toBeUndefined();
		});

		it('should not leave orphaned state in stateStore when PAR fails', async () => {
			const stateEntries = new Map<string, StoredState>();
			const key = await generateClientAssertionKey('main', 'ES256');

			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
					return jsonResponse(200, createPrMetadata());
				}
				if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
					return jsonResponse(200, createAsMetadata());
				}
				if (url === `${ISSUER}/oauth/par`) {
					return jsonResponse(400, { error: 'invalid_request', error_description: 'par failed' });
				}
				throw new Error(`unexpected fetch to ${url}`);
			});

			using oauth = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key],
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
				},
				stores: {
					sessions: new MemoryStore(),
					states: {
						get: (k) => stateEntries.get(k),
						set: (k, v) => {
							stateEntries.set(k, v);
						},
						delete: (k) => {
							stateEntries.delete(k);
						},
						clear: () => {
							stateEntries.clear();
						},
					},
				},
				fetch: mockFetch,
			});

			await expect(oauth.authorize({ target: { type: 'account', identifier: TEST_DID } })).rejects.toThrow(
				'par failed',
			);
			expect(stateEntries.size).toBe(0);
		});

		it('should reject JARM response parameter on callback', async () => {
			const { oauth } = await createTestClient();

			await expect(oauth.callback(new URLSearchParams({ response: 'eyJ...' }))).rejects.toThrow(
				'JARM response mode is not supported',
			);
		});
	});

	describe('revoke, restore, and store errors', () => {
		it('should treat revoke on missing or corrupt session as idempotent', async () => {
			const { oauth, sessions } = await createTestClient();

			await expect(oauth.revoke('missing-session')).resolves.toBeUndefined();

			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- testing corrupt stored data
			sessions.set('corrupt-session', { bad: true } as unknown as StoredSession);
			await expect(oauth.revoke('corrupt-session')).resolves.toBeUndefined();
			expect(sessions.get('corrupt-session')).toBeUndefined();
		});

		it('should delete stored session when restore fails with AuthMethodUnsatisfiableError', async () => {
			const key1 = await generateClientAssertionKey('key-1', 'ES256');
			const key2 = await generateClientAssertionKey('key-2', 'ES256');
			const sessions = new MemoryStore<string, StoredSession>({});
			const states = new MemoryStore<string, StoredState>({});

			const actorResolver: ActorResolver = {
				resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
			};
			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
					return jsonResponse(200, createPrMetadata());
				}
				if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
					return jsonResponse(200, createAsMetadata());
				}
				if (url === `${ISSUER}/oauth/par`) {
					return jsonResponse(200, { request_uri: 'urn:req:1', expires_in: 60 });
				}
				if (url === `${ISSUER}/oauth/token`) {
					return jsonResponse(200, {
						access_token: 'access-1',
						refresh_token: 'refresh-1',
						token_type: 'DPoP',
						expires_in: 3600,
						scope: 'atproto',
						sub: TEST_DID,
					});
				}
				throw new Error(`unexpected fetch to ${url}`);
			});

			using oauth1 = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key1],
				actorResolver,
				stores: { sessions, states },
				fetch: mockFetch,
			});

			const { stateId } = await oauth1.authorize({ target: { type: 'account', identifier: TEST_DID } });
			await oauth1.callback(new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }));
			expect(sessions.get(TEST_DID)).toBeDefined();

			// rotate keyset, removing key-1
			using oauth2 = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key2],
				actorResolver,
				stores: { sessions, states },
				fetch: mockFetch,
			});

			await expect(oauth2.restore(TEST_DID)).rejects.toThrow(AuthMethodUnsatisfiableError);
			expect(sessions.get(TEST_DID)).toBeUndefined();
		});

		it('should propagate sessionStore.get() errors instead of throwing TokenRefreshError', async () => {
			const key = await generateClientAssertionKey('main', 'ES256');
			const dbError = new Error('redis connection refused');

			using oauth = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key],
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
				},
				stores: {
					sessions: {
						get: async () => {
							throw dbError;
						},
						set: async () => {},
						delete: async () => {},
						clear: async () => {},
					},
					states: new MemoryStore(),
				},
			});

			await expect(oauth.restore(TEST_DID)).rejects.toBe(dbError);
		});

		it('should swallow metadata cache errors without failing authorize()', async () => {
			const key = await generateClientAssertionKey('main', 'ES256');
			const brokenCache = {
				get: async () => {
					throw new Error('cache read down');
				},
				set: async () => {
					throw new Error('cache write down');
				},
				delete: async () => {},
				clear: async () => {},
			};

			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
					return jsonResponse(200, createPrMetadata());
				}
				if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
					return jsonResponse(200, createAsMetadata());
				}
				if (url === `${ISSUER}/oauth/par`) {
					return jsonResponse(200, { request_uri: 'urn:req:1', expires_in: 60 });
				}
				throw new Error(`unexpected fetch to ${url}`);
			});

			using oauth = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key],
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
				},
				stores: {
					sessions: new MemoryStore(),
					states: new MemoryStore(),
					asMetadata: brokenCache,
					prMetadata: brokenCache,
				},
				fetch: mockFetch,
			});

			const { url } = await oauth.authorize({ target: { type: 'account', identifier: TEST_DID } });
			expect(url.origin).toBe(ISSUER);
		});

		it('should delete corrupt stored session and throw TokenInvalidError on restore', async () => {
			const { oauth, sessions } = await createTestClient();
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- testing corrupt stored data
			sessions.set(TEST_DID, { tokenSet: null } as unknown as StoredSession);

			await expect(oauth.restore(TEST_DID)).rejects.toThrow(TokenInvalidError);
			expect(sessions.get(TEST_DID)).toBeUndefined();
		});

		it('should revoke new token and delete stale session when sessionStore.set() fails during refresh', async () => {
			const key = await generateClientAssertionKey('main', 'ES256');
			const backing = new Map<string, StoredSession>();
			const revokedTokens: string[] = [];
			let failWrites = false;
			let tokenSeq = 0;

			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
					return jsonResponse(200, createPrMetadata());
				}
				if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
					return jsonResponse(200, createAsMetadata());
				}
				if (url === `${ISSUER}/oauth/par`) {
					return jsonResponse(200, { request_uri: 'urn:req:1', expires_in: 60 });
				}
				if (url === `${ISSUER}/oauth/token`) {
					tokenSeq += 1;
					return jsonResponse(200, {
						access_token: `access-${tokenSeq}`,
						refresh_token: `refresh-${tokenSeq}`,
						token_type: 'DPoP',
						expires_in: 3600,
						scope: 'atproto',
						sub: TEST_DID,
					});
				}
				if (url === `${ISSUER}/oauth/revoke`) {
					const body = input instanceof Request ? await input.clone().text() : '';
					const tok = new URLSearchParams(body).get('token');
					if (tok) {
						revokedTokens.push(tok);
					}
					return jsonResponse(200);
				}
				throw new Error(`unexpected fetch to ${url}`);
			});

			using oauth = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key],
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
				},
				stores: {
					sessions: {
						get: (k) => backing.get(k),
						set: (k, v) => {
							if (failWrites) {
								throw new Error('disk full');
							}
							backing.set(k, v);
						},
						delete: (k) => {
							backing.delete(k);
						},
						clear: () => {
							backing.clear();
						},
					},
					states: new MemoryStore(),
				},
				fetch: mockFetch,
			});

			const { stateId } = await oauth.authorize({ target: { type: 'account', identifier: TEST_DID } });
			await oauth.callback(new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }));

			failWrites = true;
			await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow('disk full');
			expect(revokedTokens).toEqual(['refresh-2']);
			expect(backing.get(TEST_DID)).toBeUndefined();
		});
	});

	describe('OAuthSession.handle() hardening and concurrency', () => {
		it('should not attach credentials when given an absolute URL to another origin', async () => {
			let capturedHeaders: Headers | undefined;
			const key = await generateClientAssertionKey('main', 'ES256');
			const mockFetch = vi.fn(
				async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
					const url = input instanceof Request ? input.url : String(input);
					if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
						return jsonResponse(200, createPrMetadata());
					}
					if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
						return jsonResponse(200, createAsMetadata());
					}
					if (url === `${ISSUER}/oauth/par`) {
						return jsonResponse(200, { request_uri: 'urn:req:1', expires_in: 60 });
					}
					if (url === `${ISSUER}/oauth/token`) {
						return jsonResponse(200, {
							access_token: 'access-secret',
							refresh_token: 'refresh-secret',
							token_type: 'DPoP',
							expires_in: 3600,
							scope: 'atproto',
							sub: TEST_DID,
						});
					}
					if (url === 'https://other.example.com/blob') {
						capturedHeaders = new Headers(input instanceof Request ? input.headers : init?.headers);
						return new Response('ok', { status: 200 });
					}
					throw new Error(`unexpected fetch to ${url}`);
				},
			);

			using oauth = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key],
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
				},
				stores: { sessions: new MemoryStore(), states: new MemoryStore() },
				fetch: mockFetch,
			});

			const { stateId } = await oauth.authorize({ target: { type: 'account', identifier: TEST_DID } });
			const { session } = await oauth.callback(
				new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }),
			);

			const res = await session.handle('https://other.example.com/blob');
			expect(res.status).toBe(200);
			expect(capturedHeaders?.get('authorization')).toBeNull();
			expect(capturedHeaders?.get('dpop')).toBeNull();
		});

		it('should not refresh or delete session on 401 invalid_token from a cross-origin redirect', async () => {
			let refreshCount = 0;
			const { sessions, completeLogin } = await createTestClient({
				onTokenRequest(params) {
					if (params.get('grant_type') === 'refresh_token') {
						refreshCount += 1;
					}
				},
				onResourceRequest() {
					const res = new Response(null, {
						status: 401,
						headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
					});
					Object.defineProperty(res, 'redirected', { value: true });
					Object.defineProperty(res, 'url', { value: 'https://cdn.example.com/presigned' });
					return res;
				},
			});

			const { session } = await completeLogin();
			const res = await session.handle('/xrpc/com.atproto.sync.getBlob');

			expect(res.status).toBe(401);
			expect(refreshCount).toBe(0);
			expect(sessions.get(TEST_DID)).toBeDefined();
		});

		it('should coalesce concurrent 401 invalid_token retries into a single refresh', async () => {
			let refreshCount = 0;
			const { completeLogin } = await createTestClient({
				onTokenRequest(params) {
					if (params.get('grant_type') === 'refresh_token') {
						refreshCount += 1;
					}
				},
				onResourceRequest(_url, req) {
					if (req.headers.get('authorization') === 'DPoP access-1') {
						return new Response(null, {
							status: 401,
							headers: { 'WWW-Authenticate': 'DPoP error="invalid_token"' },
						});
					}
					return jsonResponse(200, { ok: true });
				},
			});

			const { session } = await completeLogin();

			const [r1, r2] = await Promise.all([
				session.handle('/xrpc/com.atproto.server.getSession'),
				session.handle('/xrpc/com.atproto.server.getSession'),
			]);

			expect(r1.status).toBe(200);
			expect(r2.status).toBe(200);
			expect(refreshCount).toBe(1);
		});

		it('should not delete a newer session written by concurrent re-login on 401 retry failure', async () => {
			const hook: { triggerRelogin?: () => Promise<void> } = {};
			let callCount = 0;

			const { sessions, completeLogin } = await createTestClient({
				onResourceRequest: async () => {
					callCount += 1;
					if (callCount === 2 && hook.triggerRelogin) {
						await hook.triggerRelogin();
					}
					return new Response(null, {
						status: 401,
						headers: { 'WWW-Authenticate': 'DPoP error="invalid_token"' },
					});
				},
			});

			const { session } = await completeLogin();
			hook.triggerRelogin = async () => {
				await completeLogin();
			};

			const res = await session.handle('/xrpc/com.atproto.server.getSession');
			expect(res.status).toBe(401);
			// newer session from re-login must remain intact
			expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-3');
		});

		it('should adopt updated DPoP key on existing OAuthSession after re-login', async () => {
			const seenJwkXs: string[] = [];
			const { completeLogin } = await createTestClient({
				onResourceRequest(_url, req) {
					const dpop = req.headers.get('dpop')!;
					const headerPart = dpop.split('.')[0]!.replaceAll('-', '+').replaceAll('_', '/');
					const header: unknown = JSON.parse(atob(headerPart));
					assert(
						typeof header === 'object' &&
							header !== null &&
							'jwk' in header &&
							typeof header.jwk === 'object' &&
							header.jwk !== null &&
							'x' in header.jwk &&
							typeof header.jwk.x === 'string',
					);
					seenJwkXs.push(header.jwk.x);
					return jsonResponse(200, { ok: true });
				},
			});

			const { session } = await completeLogin();
			await session.handle('/xrpc/com.atproto.server.getSession');

			// re-login mints a new DPoP key under the same DID
			await completeLogin();
			await session.handle('/xrpc/com.atproto.server.getSession');

			expect(seenJwkXs).toHaveLength(2);
			expect(seenJwkXs[0]).not.toBe(seenJwkXs[1]);
		});

		it('should not resurrect a session deleted while refresh is in flight', async () => {
			const refreshGate = Promise.withResolvers<void>();
			const refreshStarted = Promise.withResolvers<void>();

			const { oauth, sessions, revokedTokens, completeLogin } = await createTestClient({
				async onTokenRequest(params) {
					if (params.get('grant_type') === 'refresh_token') {
						refreshStarted.resolve();
						await refreshGate.promise;
					}
				},
			});

			await completeLogin();

			const refreshPromise = oauth.restore(TEST_DID, { refresh: true });
			await refreshStarted.promise;

			// sign out while refresh is in flight
			await oauth.revoke(TEST_DID);
			expect(sessions.get(TEST_DID)).toBeUndefined();

			refreshGate.resolve();
			await expect(refreshPromise).rejects.toThrow(TokenRefreshError);

			// session must remain deleted and orphaned refreshed token revoked
			expect(sessions.get(TEST_DID)).toBeUndefined();
			expect(revokedTokens).toContain('refresh-2');
		});

		it('should not immediately mark short-lived tokens stale', async () => {
			let refreshCount = 0;
			const { oauth, completeLogin } = await createTestClient({
				onTokenRequest(params) {
					if (params.get('grant_type') === 'authorization_code') {
						return jsonResponse(200, {
							access_token: 'short-access',
							refresh_token: 'short-refresh',
							token_type: 'DPoP',
							expires_in: 30,
							scope: 'atproto',
							sub: TEST_DID,
						});
					}
					if (params.get('grant_type') === 'refresh_token') {
						refreshCount += 1;
					}
				},
			});

			await completeLogin();
			const restored = await oauth.restore(TEST_DID, { refresh: 'auto' });
			const info = await restored.getTokenInfo('auto');

			expect(info.sub).toBe(TEST_DID);
			expect(refreshCount).toBe(0);
		});

		it('should recover from lockless invalid_grant if another process rotated the token', async () => {
			const hook: { rotateExternally?: () => void } = {};

			const { oauth, sessions, completeLogin } = await createTestClient({
				onTokenRequest(params) {
					if (params.get('grant_type') === 'refresh_token') {
						hook.rotateExternally?.();
						return jsonResponse(400, {
							error: 'invalid_grant',
							error_description: 'refresh token already used',
						});
					}
				},
			});

			await completeLogin();

			hook.rotateExternally = () => {
				const existing = sessions.get(TEST_DID)!;
				sessions.set(TEST_DID, {
					...existing,
					tokenSet: {
						...existing.tokenSet,
						access_token: 'rotated-by-peer',
						refresh_token: 'rotated-refresh-by-peer',
					},
				});
			};

			const restored = await oauth.restore(TEST_DID, { refresh: true });
			const info = await restored.getTokenInfo(false);
			expect(info.sub).toBe(TEST_DID);
			expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('rotated-by-peer');
		});
	});

	describe('DX and lifecycle additions', () => {
		it('should propagate AbortSignal across restore, callback, revoke, and getTokenInfo', async () => {
			const { oauth, completeLogin } = await createTestClient();
			const { session } = await completeLogin();

			const aborted = AbortSignal.abort(new Error('cancelled'));

			await expect(oauth.restore(TEST_DID, { signal: aborted })).rejects.toThrow('cancelled');
			await expect(oauth.revoke(TEST_DID, { signal: aborted })).rejects.toThrow('cancelled');
			await expect(oauth.callback(new URLSearchParams(), { signal: aborted })).rejects.toThrow('cancelled');
			await expect(session.getTokenInfo({ signal: aborted })).rejects.toThrow('cancelled');

			// non-aborted signal works via options object
			const info = await session.getTokenInfo({ refresh: false, signal: new AbortController().signal });
			expect(info.sub).toBe(TEST_DID);
		});

		it('should classify permanent vs transient errors via isSessionInvalidError', () => {
			expect(isSessionInvalidError(new TokenRefreshError(TEST_DID, 'revoked'))).toBe(true);
			expect(isSessionInvalidError(new TokenRevokedError(TEST_DID))).toBe(true);
			expect(isSessionInvalidError(new TokenInvalidError(TEST_DID))).toBe(true);
			expect(isSessionInvalidError(new AuthMethodUnsatisfiableError('missing key'))).toBe(true);
			expect(
				isSessionInvalidError(new OAuthResponseError(new Response(null, { status: 400 }), 'invalid_grant')),
			).toBe(true);
			expect(
				isSessionInvalidError(new OAuthResponseError(new Response(null, { status: 400 }), 'invalid_client')),
			).toBe(true);
			expect(
				isSessionInvalidError(new OAuthResponseError(new Response(null, { status: 500 }), 'server_error')),
			).toBe(false);
			expect(isSessionInvalidError(new TypeError('fetch failed'))).toBe(false);
			expect(isSessionInvalidError(new Error('timeout'))).toBe(false);
		});

		it('should delete session on 400 invalid_client during refresh', async () => {
			const { oauth, sessions, completeLogin } = await createTestClient({
				onTokenRequest(params) {
					if (params.get('grant_type') === 'refresh_token') {
						return jsonResponse(400, {
							error: 'invalid_client',
							error_description: 'client unknown',
						});
					}
				},
			});

			await completeLogin();
			await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow(TokenRefreshError);
			expect(sessions.get(TEST_DID)).toBeUndefined();
		});

		it('should enforce expectedState before consuming stateStore for login CSRF protection', async () => {
			const { oauth, states } = await createTestClient();
			const { stateId } = await oauth.authorize({ target: { type: 'account', identifier: TEST_DID } });

			// mismatched expectedState must reject without deleting the stored state
			await expect(
				oauth.callback(new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }), {
					expectedState: 'wrong-state',
				}),
			).rejects.toThrow('state mismatch');
			expect(states.get(stateId)).toBeDefined();

			// matching expectedState succeeds and consumes state
			const { session } = await oauth.callback(
				new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }),
				{ expectedState: stateId },
			);
			expect(session.did).toBe(TEST_DID);
			expect(states.get(stateId)).toBeUndefined();
		});

		it('should forward display, uiLocales, maxAge, and authorizationDetails in PAR', async () => {
			let capturedPar: URLSearchParams | undefined;
			const { oauth } = await createTestClient({
				onParRequest(params) {
					capturedPar = params;
				},
			});

			await oauth.authorize({
				target: { type: 'account', identifier: TEST_DID },
				display: 'popup',
				uiLocales: 'ja-JP en-US',
				maxAge: 300,
				authorizationDetails: [{ type: 'custom_resource', actions: ['read'] }],
			});

			assert(capturedPar !== undefined);
			expect(capturedPar.get('display')).toBe('popup');
			expect(capturedPar.get('ui_locales')).toBe('ja-JP en-US');
			expect(capturedPar.get('max_age')).toBe('300');
			expect(JSON.parse(capturedPar.get('authorization_details')!)).toEqual([
				{ type: 'custom_resource', actions: ['read'] },
			]);

			await expect(
				oauth.authorize({
					target: { type: 'account', identifier: TEST_DID },
					maxAge: -1,
				}),
			).rejects.toThrow(RangeError);
		});

		it('should support configurable stateTtl', async () => {
			const key = await generateClientAssertionKey('main', 'ES256');
			const states = new MemoryStore<string, StoredState>({});

			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
					return jsonResponse(200, createPrMetadata());
				}
				if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
					return jsonResponse(200, createAsMetadata());
				}
				if (url === `${ISSUER}/oauth/par`) {
					return jsonResponse(200, { request_uri: 'urn:req:1', expires_in: 60 });
				}
				throw new Error(`unexpected fetch to ${url}`);
			});

			using oauth = new OAuthClient({
				metadata: {
					client_id: 'https://app.example.com/oauth-client-metadata.json',
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
				},
				keyset: [key],
				actorResolver: {
					resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
				},
				stores: { sessions: new MemoryStore(), states },
				stateTtl: 60 * 60 * 1000,
				fetch: mockFetch,
			});

			const before = Date.now();
			const { stateId } = await oauth.authorize({ target: { type: 'account', identifier: TEST_DID } });
			const stored = states.get(stateId)!;

			expect(stored.expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
		});

		it('should expose serverMetadata on OAuthSession and return unsubscribe from addEventListener', async () => {
			const { oauth, completeLogin } = await createTestClient();

			const events: SessionEvent[] = [];
			const unsubscribe = oauth.addEventListener((event) => {
				events.push(event);
			});

			const { session } = await completeLogin();
			expect(session.serverMetadata.issuer).toBe(ISSUER);
			expect(events).toHaveLength(1);

			unsubscribe();
			await oauth.revoke(TEST_DID);
			expect(events).toHaveLength(1);
		});

		it('should fetch and validate remote client metadata via OAuthClient.fetchMetadata()', async () => {
			const clientId = 'https://app.example.com/oauth-client-metadata.json';
			const mockFetch = vi.fn(async () =>
				jsonResponse(200, {
					client_id: clientId,
					redirect_uris: ['https://app.example.com/oauth/callback'],
					scope: 'atproto',
					token_endpoint_auth_method: 'none',
					dpop_bound_access_tokens: true,
				}),
			);

			const metadata = await OAuthClient.fetchMetadata({ clientId, fetch: mockFetch });
			expect(metadata.client_id).toBe(clientId);

			await expect(
				OAuthClient.fetchMetadata({ clientId: 'http://localhost', fetch: mockFetch }),
			).rejects.toThrow(OAuthResolverError);

			const mismatchFetch = vi.fn(async () =>
				jsonResponse(200, {
					client_id: 'https://other.example.com/client.json',
					redirect_uris: ['https://other.example.com/callback'],
				}),
			);
			await expect(OAuthClient.fetchMetadata({ clientId, fetch: mismatchFetch })).rejects.toThrow(
				'client_id mismatch',
			);
		});

		it('should preserve loopback client_id on StoredSession across scope changes', async () => {
			const sessions = new MemoryStore<string, StoredSession>({});
			const states = new MemoryStore<string, StoredState>({});
			const tokenClientIds: string[] = [];
			const revokeClientIds: string[] = [];
			let tokenSeq = 0;

			const actorResolver: ActorResolver = {
				resolve: async () => ({ did: TEST_DID, handle: 'alice.example.com', pds: PDS_URL }),
			};

			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				const url = input instanceof Request ? input.url : String(input);
				if (url === `${PDS_URL}/.well-known/oauth-protected-resource`) {
					return jsonResponse(200, createPrMetadata());
				}
				if (url === `${ISSUER}/.well-known/oauth-authorization-server`) {
					return jsonResponse(200, {
						...createAsMetadata(),
						token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
					});
				}
				if (url === `${ISSUER}/oauth/par`) {
					return jsonResponse(200, { request_uri: 'urn:req:1', expires_in: 60 });
				}
				if (url === `${ISSUER}/oauth/token`) {
					const body = input instanceof Request ? await input.clone().text() : '';
					const cid = new URLSearchParams(body).get('client_id');
					if (cid) {
						tokenClientIds.push(cid);
					}
					tokenSeq += 1;
					return jsonResponse(200, {
						access_token: `access-${tokenSeq}`,
						refresh_token: `refresh-${tokenSeq}`,
						token_type: 'DPoP',
						expires_in: 3600,
						scope: 'atproto',
						sub: TEST_DID,
					});
				}
				if (url === `${ISSUER}/oauth/revoke`) {
					const body = input instanceof Request ? await input.clone().text() : '';
					const cid = new URLSearchParams(body).get('client_id');
					if (cid) {
						revokeClientIds.push(cid);
					}
					return jsonResponse(200);
				}
				throw new Error(`unexpected fetch to ${url}`);
			});

			// v1 loopback client signs in with scope 'atproto'
			using v1 = new OAuthClient({
				metadata: {
					redirect_uris: ['http://127.0.0.1/callback'],
					scope: 'atproto',
				},
				actorResolver,
				stores: { sessions, states },
				fetch: mockFetch,
			});

			const { stateId } = await v1.authorize({
				target: { type: 'account', identifier: TEST_DID },
				redirectUri: 'http://127.0.0.1:43210/callback',
			});
			await v1.callback(new URLSearchParams({ code: 'code-1', state: stateId, iss: ISSUER }));

			const originalClientId = v1.metadata.client_id!;
			expect(sessions.get(TEST_DID)?.clientId).toBe(originalClientId);

			// v2 loopback client upgrades scope -> different metadata.client_id, but restore/refresh/revoke use v1's client_id
			using v2 = new OAuthClient({
				metadata: {
					redirect_uris: ['http://127.0.0.1/callback'],
					scope: 'atproto transition:generic',
				},
				actorResolver,
				stores: { sessions, states },
				fetch: mockFetch,
			});
			expect(v2.metadata.client_id).not.toBe(originalClientId);

			await v2.restore(TEST_DID, { refresh: true });
			expect(tokenClientIds).toEqual([originalClientId, originalClientId]);
			expect(sessions.get(TEST_DID)?.clientId).toBe(originalClientId);

			await v2.revoke(TEST_DID);
			expect(revokeClientIds).toEqual([originalClientId]);
		});
	});
});
