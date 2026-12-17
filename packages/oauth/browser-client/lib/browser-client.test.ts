import type { ActorResolver } from '@atcute/identity-resolver';
import type { Did } from '@atcute/lexicons';
import { fromBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureOAuth } from './config.ts';
import { createDpopProofSigner, generateDpopKey, generatePkce, sha256Base64Url } from './crypto.ts';
import { dpopFetch } from './dpop.ts';
import { AuthorizationError, FetchResponseError, LoginError, TokenRefreshError } from './errors.ts';
import { createAuthorizationUrl, finalizeAuthorization } from './exchange.ts';
import {
	deleteStoredSession,
	getSession,
	getStoredSession,
	listStoredSessions,
	signOut,
	storeSession,
} from './sessions.ts';
import { getDpopNonce, initStore, readState, setDpopNonce, writeState } from './store.ts';
import type { Session } from './types.ts';
import { OAuthUserAgent } from './user-agent.ts';

// #region browser globals harness

class MemoryStorage implements Storage {
	#data = new Map<string, string>();
	failWrites = false;

	get length(): number {
		return this.#data.size;
	}

	clear(): void {
		this.#data.clear();
	}

	getItem(key: string): string | null {
		return this.#data.get(key) ?? null;
	}

	key(index: number): string | null {
		return Array.from(this.#data.keys())[index] ?? null;
	}

	removeItem(key: string): void {
		this.#data.delete(key);
	}

	setItem(key: string, value: string): void {
		if (this.failWrites) {
			throw new DOMException('Quota exceeded', 'QuotaExceededError');
		}
		this.#data.set(key, value);
	}
}

class MockLockManager {
	#queues = new Map<string, Promise<void>>();
	requestCount = 0;
	lastLockName: string | undefined;

	async request<T>(
		name: string,
		optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T),
		maybeCb?: (lock: Lock | null) => Promise<T> | T,
	): Promise<T> {
		this.requestCount++;
		this.lastLockName = name;
		const options: LockOptions = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
		const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;

		options.signal?.throwIfAborted();

		const prev = this.#queues.get(name) ?? Promise.resolve();
		const next = Promise.withResolvers<void>();
		const tail = prev.then(() => next.promise);
		this.#queues.set(name, tail);

		try {
			if (options.signal) {
				await new Promise<void>((resolve, reject) => {
					const onAbort = () => reject(options.signal!.reason);
					options.signal!.addEventListener('abort', onAbort, { once: true });
					void prev.then(() => {
						options.signal!.removeEventListener('abort', onAbort);
						resolve();
					});
				});
			} else {
				await prev;
			}

			return await cb({ name, mode: options.mode ?? 'exclusive' });
		} finally {
			next.resolve();
			if (this.#queues.get(name) === tail) {
				this.#queues.delete(name);
			}
		}
	}
}

const TEST_DID: Did = 'did:plc:ia76kvnndjutgedggx2ibrem';
const TEST_PDS = 'https://pds.example.com';
const TEST_ISSUER = 'https://auth.example.com';
const CLIENT_ID = 'https://app.example.com/client-metadata.json';
const REDIRECT_URI = 'https://app.example.com/callback';

const decodeJwtSegment = (segment: string): Record<string, any> => {
	return JSON.parse(decodeUtf8From(fromBase64Url(segment)));
};

const asRequest = (input: RequestInfo | URL): Request => {
	if (!(input instanceof Request)) {
		throw new TypeError(`expected Request`);
	}
	return input;
};

const makeSession = async (overrides?: Partial<Session['token']>): Promise<Session> => {
	const dpopKey = await generateDpopKey();
	return {
		dpopKey,
		info: {
			sub: TEST_DID,
			aud: TEST_PDS,
			server: {
				issuer: TEST_ISSUER,
				token_endpoint: `${TEST_ISSUER}/oauth/token`,
				revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
			},
		},
		token: {
			scope: 'atproto',
			type: 'DPoP',
			access: 'access-1',
			refresh: 'refresh-1',
			expires_at: Date.now() + 300_000,
			...overrides,
		},
	};
};

// #endregion

let localStore: MemoryStorage;
let sessionStore: MemoryStorage;
let lockManager: MockLockManager;
let storagePrefix: string;
let mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;
let resolveIdentity: ReturnType<typeof vi.fn<ActorResolver['resolve']>>;
let identityResolver: ActorResolver;

beforeEach(() => {
	localStore = new MemoryStorage();
	sessionStore = new MemoryStorage();
	lockManager = new MockLockManager();
	storagePrefix = `atcute-test-${Math.random().toString(36).slice(2)}`;
	mockFetch = vi.fn<typeof fetch>();

	vi.stubGlobal('localStorage', localStore);
	vi.stubGlobal('sessionStorage', sessionStore);
	vi.stubGlobal('fetch', mockFetch);
	vi.stubGlobal('navigator', { locks: lockManager });

	resolveIdentity = vi.fn(async () => ({
		did: TEST_DID,
		handle: 'alice.example.com' as const,
		pds: TEST_PDS,
	}));
	identityResolver = { resolve: resolveIdentity };

	configureOAuth({
		metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
		identityResolver,
		storageName: storagePrefix,
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('crypto', () => {
	it('generates ES256 keys and signs verifiable DPoP proofs', async () => {
		const jwk = await generateDpopKey();
		expect(jwk.kty).toBe('EC');
		expect(jwk.crv).toBe('P-256');
		expect(jwk.alg).toBe('ES256');

		// simulate a localStorage JSON round-trip (new object reference)
		const parsed = JSON.parse(JSON.stringify(jwk));
		const sign = createDpopProofSigner(parsed);
		const ath = await sha256Base64Url('my-access-token');
		const jwt = await sign('POST', 'https://pds.example.com/xrpc/test', 'nonce-123', ath);

		const parts = jwt.split('.');
		expect(parts).toHaveLength(3);

		const header = decodeJwtSegment(parts[0]!);
		const payload = decodeJwtSegment(parts[1]!);
		expect(header.alg).toBe('ES256');
		expect(header.typ).toBe('dpop+jwt');
		expect(header.jwk).toEqual({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y });
		expect(payload).toMatchObject({
			htm: 'POST',
			htu: 'https://pds.example.com/xrpc/test',
			nonce: 'nonce-123',
			ath,
		});

		// verify cryptographic signature using WebCrypto
		const publicKey = await crypto.subtle.importKey(
			'jwk',
			header.jwk,
			{ name: 'ECDSA', namedCurve: 'P-256' },
			false,
			['verify'],
		);
		const valid = await crypto.subtle.verify(
			{ name: 'ECDSA', hash: 'SHA-256' },
			publicKey,
			fromBase64Url(parts[2]!),
			encodeUtf8(`${parts[0]}.${parts[1]}`),
		);
		expect(valid).toBe(true);
	});

	it('generates valid S256 PKCE pairs', async () => {
		const pkce = await generatePkce();
		expect(pkce.method).toBe('S256');
		expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
		expect(pkce.challenge).toBe(await sha256Base64Url(pkce.verifier));
	});
});

describe('store', () => {
	it('reads existing v2 localStorage sessions seamlessly and ignores non-DID keys', async () => {
		const session = await makeSession();
		// write a v2 envelope directly with legacy extra server metadata fields
		localStore.setItem(
			`${storagePrefix}:sessions:${TEST_DID}`,
			JSON.stringify({
				value: {
					...session,
					info: {
						...session.info,
						server: {
							...session.info.server,
							authorization_endpoint: `${TEST_ISSUER}/oauth/authorize`,
							pushed_authorization_request_endpoint: `${TEST_ISSUER}/oauth/par`,
							introspection_endpoint: `${TEST_ISSUER}/oauth/introspect`,
						},
					},
				},
				expiresAt: null,
				revision: 42,
			}),
		);
		localStore.setItem(`${storagePrefix}:sessions:not-a-did`, JSON.stringify({ value: session }));

		const loaded = await getSession(TEST_DID);
		expect(loaded.token.access).toBe('access-1');
		expect(listStoredSessions()).toEqual([TEST_DID]);
	});

	it('keeps sessions in memory and calls onPersistError on quota errors', async () => {
		const onPersistError = vi.fn();
		configureOAuth({
			metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
			identityResolver,
			storageName: storagePrefix,
			onPersistError,
		});

		const session = await makeSession();
		localStore.failWrites = true;
		storeSession(TEST_DID, session);

		expect(onPersistError).toHaveBeenCalledTimes(1);
		expect(onPersistError.mock.calls[0]?.[0]).toBe(TEST_DID);
		expect(listStoredSessions()).toEqual([TEST_DID]);

		const loaded = await getSession(TEST_DID);
		expect(loaded.token.access).toBe('access-1');
	});

	it('prunes expired states opportunistically and persists nonces in sessionStorage', async () => {
		const dpopKey = await generateDpopKey();
		const server = { issuer: TEST_ISSUER, token_endpoint: `${TEST_ISSUER}/oauth/token` };

		// plant an expired state
		localStore.setItem(
			`${storagePrefix}:states:expired-sid`,
			JSON.stringify({
				value: { dpopKey, metadata: server, verifier: 'old', state: null },
				expiresAt: Date.now() - 1_000,
			}),
		);

		writeState('fresh-sid', { dpopKey, metadata: server, verifier: 'v', state: { from: '/' } });

		expect(localStore.getItem(`${storagePrefix}:states:expired-sid`)).toBeNull();
		expect(readState('fresh-sid')?.verifier).toBe('v');

		// nonces survive in-memory cache reset via sessionStorage
		setDpopNonce(TEST_PDS, 'nonce-abc');
		initStore(storagePrefix);
		expect(getDpopNonce(TEST_PDS)?.value).toBe('nonce-abc');
	});

	it('prunes expired refresh-less sessions lazily on read and list', async () => {
		const ephemeral = await makeSession({
			refresh: undefined,
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, ephemeral);

		expect(getStoredSession(TEST_DID)).toBeUndefined();
		expect(listStoredSessions()).toEqual([]);
		expect(localStore.getItem(`${storagePrefix}:sessions:${TEST_DID}`)).toBeNull();
	});
});

describe('dpopFetch', () => {
	it('retries once on resource server use_dpop_nonce and gates concurrent cold-start requests', async () => {
		const jwk = await generateDpopKey();
		const sign = createDpopProofSigner(jwk);

		const noncesSeen: Array<string | undefined> = [];
		let callCount = 0;

		mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			const proof = req.headers.get('dpop')!;
			const payload = decodeJwtSegment(proof.split('.')[1]!);
			noncesSeen.push(payload.nonce);
			callCount++;

			if (payload.nonce !== 'fresh-nonce') {
				return new Response(null, {
					status: 401,
					headers: {
						'www-authenticate': 'DPoP error="use_dpop_nonce"',
						'dpop-nonce': 'fresh-nonce',
					},
				});
			}

			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json', 'dpop-nonce': 'fresh-nonce' },
			});
		});

		// fire two concurrent requests on a cold origin: request 2 should wait for request 1's nonce
		const [res1, res2] = await Promise.all([
			dpopFetch(sign, 'resource-server', new URL(`${TEST_PDS}/xrpc/one?foo=bar`), {
				headers: { authorization: 'DPoP tok' },
			}),
			dpopFetch(sign, 'resource-server', new URL(`${TEST_PDS}/xrpc/two`), {
				headers: { authorization: 'DPoP tok' },
			}),
		]);

		expect(res1.status).toBe(200);
		expect(res2.status).toBe(200);
		// 1 initial 401 + 1 retry for req1 + 1 direct 200 for req2 = 3 fetches (not 4!)
		expect(callCount).toBe(3);
		expect(noncesSeen).toEqual([undefined, 'fresh-nonce', 'fresh-nonce']);
	});

	it('does not gate follow-up bursts on origins that never send dpop-nonce', async () => {
		const jwk = await generateDpopKey();
		const sign = createDpopProofSigner(jwk);
		const noNonceOrigin = 'https://no-nonce.example.com';

		let inFlight = 0;
		let maxConcurrent = 0;

		mockFetch.mockImplementation(async () => {
			inFlight++;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			await new Promise((r) => setTimeout(r, 20));
			inFlight--;
			return Response.json({ ok: true });
		});

		// first request probes the origin and records that it omits dpop-nonce
		const first = await dpopFetch(sign, 'resource-server', new URL(`${noNonceOrigin}/xrpc/init`));
		expect(first.status).toBe(200);
		expect(getDpopNonce(noNonceOrigin)?.value).toBe('');

		// subsequent concurrent requests must run in parallel without gating behind each other
		maxConcurrent = 0;
		await Promise.all([
			dpopFetch(sign, 'resource-server', new URL(`${noNonceOrigin}/xrpc/a`)),
			dpopFetch(sign, 'resource-server', new URL(`${noNonceOrigin}/xrpc/b`)),
			dpopFetch(sign, 'resource-server', new URL(`${noNonceOrigin}/xrpc/c`)),
		]);

		expect(maxConcurrent).toBe(3);
	});

	it('preserves a known nonce when a transient response omits dpop-nonce', async () => {
		const jwk = await generateDpopKey();
		const sign = createDpopProofSigner(jwk);

		setDpopNonce(TEST_PDS, 'known-nonce');
		mockFetch.mockImplementationOnce(async () => new Response('Bad Gateway', { status: 502 }));

		const res = await dpopFetch(sign, 'resource-server', new URL(`${TEST_PDS}/xrpc/test`));
		expect(res.status).toBe(502);
		expect(getDpopNonce(TEST_PDS)?.value).toBe('known-nonce');
	});

	it('retries auth-server 400 use_dpop_nonce with replayed body, and does not retry other 400 errors', async () => {
		const jwk = await generateDpopKey();
		const sign = createDpopProofSigner(jwk);

		const seenBodies: string[] = [];
		const seenNonces: Array<string | undefined> = [];

		mockFetch.mockImplementation(async (input) => {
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

		// a non-nonce 400 error must not be retried and its body must remain readable
		mockFetch.mockClear();
		mockFetch.mockImplementationOnce(async () =>
			Response.json({ error: 'invalid_request' }, { status: 400, headers: { 'dpop-nonce': 'as-nonce-2' } }),
		);

		const errRes = await dpopFetch(sign, 'auth-server', `${TEST_ISSUER}/oauth/par`, {
			method: 'POST',
			body: 'client_id=foo',
		});

		expect(errRes.status).toBe(400);
		expect(mockFetch).toHaveBeenCalledTimes(1);
		await expect(errRes.json()).resolves.toEqual({ error: 'invalid_request' });
	});

	it('skips use_dpop_nonce retry for unrepeatable bodies (ReadableStream or Request with body)', async () => {
		const jwk = await generateDpopKey();
		const sign = createDpopProofSigner(jwk);

		mockFetch.mockImplementation(
			async () =>
				new Response(null, {
					status: 401,
					headers: {
						'www-authenticate': 'DPoP error="use_dpop_nonce"',
						'dpop-nonce': 'stream-nonce',
					},
				}),
		);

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
		expect(mockFetch).toHaveBeenCalledTimes(1);

		mockFetch.mockClear();
		const reqWithBody = new Request(`${TEST_PDS}/xrpc/upload`, { method: 'POST', body: 'payload' });
		const reqRes = await dpopFetch(sign, 'resource-server', reqWithBody);
		expect(reqRes.status).toBe(401);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});
});

describe('sessions and locking', () => {
	it('uses lock-free fast path, scopes Web Locks by storageName, and coalesces concurrent refreshes', async () => {
		const fresh = await makeSession({ expires_at: Date.now() + 300_000 });
		storeSession(TEST_DID, fresh);

		const s1 = await getSession(TEST_DID);
		expect(s1.token.access).toBe('access-1');
		expect(lockManager.requestCount).toBe(0);

		// expire the token
		const stale = await makeSession({
			access: 'old-access',
			refresh: 'ref-1',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		let refreshCalls = 0;
		mockFetch.mockImplementation(async () => {
			refreshCalls++;
			await new Promise((r) => setTimeout(r, 20));
			return new Response(
				JSON.stringify({
					access_token: 'new-access',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
					// omit refresh_token to verify RFC 6749 §6 preservation
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		});

		const [r1, r2, r3] = await Promise.all([
			getSession(TEST_DID),
			getSession(TEST_DID),
			getSession(TEST_DID),
		]);

		expect(refreshCalls).toBe(1);
		expect(lockManager.lastLockName).toBe(`${storagePrefix}:${TEST_DID}`);
		expect(r1.token.access).toBe('new-access');
		expect(r2.token.access).toBe('new-access');
		expect(r3.token.access).toBe('new-access');
		expect(r1.token.refresh).toBe('ref-1');
	});

	it('reconciles invalid_grant when another tab broadcasts a newer revision', async () => {
		const stale = await makeSession({
			access: 'old-access',
			refresh: 'spent-ref',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		mockFetch.mockImplementationOnce(async () => {
			// simulate another tab broadcasting its rotation shortly after we got invalid_grant
			const peer = new BroadcastChannel(`${storagePrefix}:sync`);
			setTimeout(() => {
				const rotated: Session = {
					...stale,
					token: {
						...stale.token,
						access: 'peer-access',
						refresh: 'peer-ref',
						expires_at: Date.now() + 300_000,
					},
				};
				const payload = {
					store: 'sessions',
					key: TEST_DID,
					envelope: { value: rotated, expiresAt: null, revision: Date.now() + 10_000 },
					revision: Date.now() + 10_000,
				};
				// oxlint-disable-next-line unicorn/require-post-message-target-origin
				peer.postMessage(payload);
				peer.close();
			}, 30);

			return new Response(JSON.stringify({ error: 'invalid_grant' }), {
				status: 400,
				headers: { 'content-type': 'application/json' },
			});
		});

		const reconciled = await getSession(TEST_DID);
		expect(reconciled.token.access).toBe('peer-access');
		expect(reconciled.token.refresh).toBe('peer-ref');
	});

	it('throws TokenRefreshError if session is deleted, lacks a refresh token, or returns mismatched sub', async () => {
		expect(getStoredSession(TEST_DID)).toBeUndefined();
		await expect(getSession(TEST_DID)).rejects.toThrow(TokenRefreshError);

		const noRefresh = await makeSession({ refresh: undefined, expires_at: Date.now() + 10_000 });
		storeSession(TEST_DID, noRefresh);
		await expect(getSession(TEST_DID)).rejects.toThrow(TokenRefreshError);

		const stale = await makeSession({ expires_at: Date.now() - 1_000 });
		storeSession(TEST_DID, stale);
		mockFetch.mockImplementationOnce(async () =>
			Response.json({
				access_token: 'wrong-sub-tok',
				refresh_token: 'wrong-sub-ref',
				token_type: 'DPoP',
				scope: 'atproto',
				sub: 'did:plc:someoneelse000000000000000',
				expires_in: 3600,
			}),
		);
		await expect(getSession(TEST_DID)).rejects.toThrow(TokenRefreshError);
	});

	it('reads stale sessions synchronously via getStoredSession without refreshing or locking', async () => {
		const stale = await makeSession({ access: 'stale-tok', expires_at: Date.now() - 10_000 });
		storeSession(TEST_DID, stale);

		const read = getStoredSession(TEST_DID);
		expect(read?.token.access).toBe('stale-tok');
		expect(lockManager.requestCount).toBe(0);
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it('does not resurrect a session signed out mid-refresh and revokes the new token', async () => {
		const stale = await makeSession({
			access: 'old-access',
			refresh: 'ref-1',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		const refreshEntered = Promise.withResolvers<void>();
		const tokenResponseGate = Promise.withResolvers<void>();
		const revokedTokens: string[] = [];

		mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			if (req.url === `${TEST_ISSUER}/oauth/token`) {
				refreshEntered.resolve();
				await tokenResponseGate.promise;
				return Response.json({
					access_token: 'new-access',
					refresh_token: 'ref-2',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			}
			if (req.url === `${TEST_ISSUER}/oauth/revoke`) {
				const params = new URLSearchParams(await req.text());
				const token = params.get('token');
				if (token !== null) {
					revokedTokens.push(token);
				}
				return new Response(null, { status: 200 });
			}
			throw new Error(`unexpected fetch: ${req.url}`);
		});

		const refreshPromise = getSession(TEST_DID);
		await refreshEntered.promise;

		// signOut deletes locally immediately (even while revocation waits on the origin nonce gate)
		const signOutPromise = signOut(TEST_DID);
		expect(getStoredSession(TEST_DID)).toBeUndefined();

		// now let the in-flight refresh finish
		tokenResponseGate.resolve();

		await expect(refreshPromise).rejects.toThrow(TokenRefreshError);
		await signOutPromise;
		expect(getStoredSession(TEST_DID)).toBeUndefined();
		expect(revokedTokens.toSorted()).toEqual(['ref-1', 'ref-2']);
	});

	it('re-checks storage on reconcile timeout if a rotation landed without a broadcast', async () => {
		const stale = await makeSession({
			access: 'old-access',
			refresh: 'spent-ref',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		vi.useFakeTimers();
		try {
			const fetchDone = Promise.withResolvers<void>();
			mockFetch.mockImplementationOnce(async () => {
				fetchDone.resolve();
				return Response.json({ error: 'invalid_grant' }, { status: 400 });
			});

			const promise = getSession(TEST_DID);
			await fetchDone.promise;
			// advance partway so waitForNewerRevision is definitely past its initial check and sleeping
			await vi.advanceTimersByTimeAsync(500);

			// write directly to localStorage without sending a BroadcastChannel message
			const rotated: Session = {
				...stale,
				token: {
					...stale.token,
					access: 'silent-access',
					refresh: 'silent-ref',
					expires_at: Date.now() + 300_000,
				},
			};
			localStore.setItem(
				`${storagePrefix}:sessions:${TEST_DID}`,
				JSON.stringify({ value: rotated, expiresAt: null, revision: Date.now() + 10_000 }),
			);

			await vi.advanceTimersByTimeAsync(1_500);

			const reconciled = await promise;
			expect(reconciled.token.access).toBe('silent-access');
			expect(reconciled.token.refresh).toBe('silent-ref');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('auth flow, OAuthUserAgent, and confidential signOut', () => {
	it('runs PAR + finalizeAuthorization and handles callback errors', async () => {
		mockFetch.mockImplementation(async (input) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

			if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
				return Response.json({ resource: TEST_PDS, authorization_servers: [TEST_ISSUER] });
			}
			if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: TEST_ISSUER,
					authorization_endpoint: `${TEST_ISSUER}/oauth/authorize`,
					token_endpoint: `${TEST_ISSUER}/oauth/token`,
					revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
					pushed_authorization_request_endpoint: `${TEST_ISSUER}/oauth/par`,
					client_id_metadata_document_supported: true,
					response_types_supported: ['code'],
				});
			}
			if (url === `${TEST_ISSUER}/oauth/par`) {
				return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:abc', expires_in: 60 });
			}
			if (url === `${TEST_ISSUER}/oauth/token`) {
				return Response.json({
					access_token: 'tok-1',
					refresh_token: 'ref-1',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			}

			throw new Error(`unexpected fetch: ${url}`);
		});

		const authUrl = await createAuthorizationUrl({
			target: { type: 'account', identifier: 'alice.example.com' },
			scope: 'atproto',
			state: { next: '/home' },
		});

		expect(authUrl.origin + authUrl.pathname).toBe(`${TEST_ISSUER}/oauth/authorize`);
		expect(authUrl.searchParams.get('request_uri')).toBe('urn:ietf:params:oauth:request_uri:abc');

		// grab stored state sid
		const stateKeys = Array.from({ length: localStore.length }, (_, i) => localStore.key(i)!).filter((k) =>
			k.startsWith(`${storagePrefix}:states:`),
		);
		expect(stateKeys).toHaveLength(1);
		const sid = stateKeys[0]!.slice(`${storagePrefix}:states:`.length);

		// stored state should only persist minimal server metadata
		const savedState = readState(sid)!;
		expect(Object.keys(savedState.metadata).toSorted()).toEqual([
			'issuer',
			'revocation_endpoint',
			'token_endpoint',
		]);

		const { session, state } = await finalizeAuthorization(
			new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code-1' }),
		);

		expect(session.info.sub).toBe(TEST_DID);
		expect(session.info.aud).toBe(TEST_PDS);
		expect(session.token.access).toBe('tok-1');
		expect(state).toEqual({ next: '/home' });
		// account-targeted login with matching sub skips the second identity lookup on callback
		expect(resolveIdentity).toHaveBeenCalledTimes(1);

		// replaying the consumed state fails with LoginError
		await expect(
			finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code-1' })),
		).rejects.toThrow(LoginError);

		// OAuth error callback throws AuthorizationError with error code
		writeState('err-sid', savedState);
		const authErr = await finalizeAuthorization(
			new URLSearchParams({
				iss: TEST_ISSUER,
				state: 'err-sid',
				error: 'access_denied',
				error_description: 'user cancelled',
			}),
		).catch((err) => err);
		expect(authErr).toBeInstanceOf(AuthorizationError);
		expect(authErr).toMatchObject({
			error: 'access_denied',
			description: 'user cancelled',
		});
		await expect(
			finalizeAuthorization(new URLSearchParams({ state: 'err-sid', error: 'access_denied' })),
		).rejects.toThrow(LoginError);
	});

	it('resolves identity, revokes orphaned grant, and throws LoginError on issuer mismatch', async () => {
		const otherDid: Did = 'did:plc:otheruser0000000000000000';
		const otherPds = 'https://other-pds.example.com';
		const otherIssuer = 'https://other-auth.example.com';

		resolveIdentity = vi.fn(async (ident) => {
			if (ident === otherDid) {
				return { did: otherDid, handle: 'bob.example.com' as const, pds: otherPds };
			}
			return { did: TEST_DID, handle: 'alice.example.com' as const, pds: TEST_PDS };
		});
		identityResolver = { resolve: resolveIdentity };
		configureOAuth({
			metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
			identityResolver,
			storageName: storagePrefix,
		});

		const revokedTokens: string[] = [];
		mockFetch.mockImplementation(async (input) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

			if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
				return Response.json({ resource: TEST_PDS, authorization_servers: [TEST_ISSUER] });
			}
			if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: TEST_ISSUER,
					authorization_endpoint: `${TEST_ISSUER}/oauth/authorize`,
					token_endpoint: `${TEST_ISSUER}/oauth/token`,
					revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
					pushed_authorization_request_endpoint: `${TEST_ISSUER}/oauth/par`,
					client_id_metadata_document_supported: true,
					response_types_supported: ['code'],
				});
			}
			if (url === `${otherPds}/.well-known/oauth-protected-resource`) {
				return Response.json({ resource: otherPds, authorization_servers: [otherIssuer] });
			}
			if (url === `${otherIssuer}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: otherIssuer,
					authorization_endpoint: `${otherIssuer}/oauth/authorize`,
					token_endpoint: `${otherIssuer}/oauth/token`,
					pushed_authorization_request_endpoint: `${otherIssuer}/oauth/par`,
					client_id_metadata_document_supported: true,
					response_types_supported: ['code'],
				});
			}
			if (url === `${TEST_ISSUER}/oauth/par`) {
				return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:mismatch', expires_in: 60 });
			}
			if (url === `${TEST_ISSUER}/oauth/token`) {
				return Response.json({
					access_token: 'tok-bad',
					refresh_token: 'ref-bad',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: otherDid,
					expires_in: 3600,
				});
			}
			if (url === `${TEST_ISSUER}/oauth/revoke`) {
				const params = new URLSearchParams(await asRequest(input).text());
				const token = params.get('token');
				if (token !== null) {
					revokedTokens.push(token);
				}
				return new Response(null, { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		await createAuthorizationUrl({
			target: { type: 'account', identifier: 'alice.example.com' },
			scope: 'atproto',
		});

		const stateKey = Array.from({ length: localStore.length }, (_, i) => localStore.key(i)!).find((k) =>
			k.startsWith(`${storagePrefix}:states:`),
		)!;
		const sid = stateKey.slice(`${storagePrefix}:states:`.length);

		await expect(
			finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code' })),
		).rejects.toThrow(LoginError);

		expect(resolveIdentity).toHaveBeenCalledTimes(2);
		expect(revokedTokens).toEqual(['ref-bad']);
	});

	it('resolves identity on pds-targeted logins and revokes orphaned grant if resolution fails', async () => {
		const revokedTokens: string[] = [];
		let failResolve = false;

		resolveIdentity = vi.fn(async () => {
			if (failResolve) {
				throw new Error('plc outage');
			}
			return { did: TEST_DID, handle: 'alice.example.com' as const, pds: TEST_PDS };
		});
		identityResolver = { resolve: resolveIdentity };
		configureOAuth({
			metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
			identityResolver,
			storageName: storagePrefix,
		});

		mockFetch.mockImplementation(async (input) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

			if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
				return Response.json({ resource: TEST_PDS, authorization_servers: [TEST_ISSUER] });
			}
			if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
				return Response.json({
					issuer: TEST_ISSUER,
					authorization_endpoint: `${TEST_ISSUER}/oauth/authorize`,
					token_endpoint: `${TEST_ISSUER}/oauth/token`,
					revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
					pushed_authorization_request_endpoint: `${TEST_ISSUER}/oauth/par`,
					client_id_metadata_document_supported: true,
					response_types_supported: ['code'],
				});
			}
			if (url === `${TEST_ISSUER}/oauth/par`) {
				expect(asRequest(input).redirect).toBe('manual');
				return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:pds', expires_in: 60 });
			}
			if (url === `${TEST_ISSUER}/oauth/token`) {
				return Response.json({
					access_token: 'tok-pds',
					refresh_token: 'ref-pds',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			}
			if (url === `${TEST_ISSUER}/oauth/revoke`) {
				const params = new URLSearchParams(await asRequest(input).text());
				const token = params.get('token');
				if (token !== null) {
					revokedTokens.push(token);
				}
				return new Response(null, { status: 200 });
			}
			throw new Error(`unexpected fetch: ${url}`);
		});

		await createAuthorizationUrl({
			target: { type: 'pds', serviceUrl: TEST_PDS },
			scope: 'atproto',
		});

		const stateKey = Array.from({ length: localStore.length }, (_, i) => localStore.key(i)!).find((k) =>
			k.startsWith(`${storagePrefix}:states:`),
		)!;
		const sid = stateKey.slice(`${storagePrefix}:states:`.length);
		const savedState = readState(sid)!;

		// transient resolution failure after code exchange must revoke the orphaned grant
		failResolve = true;
		await expect(
			finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'code-1' })),
		).rejects.toThrow('plc outage');
		expect(revokedTokens).toEqual(['ref-pds']);

		// when resolution succeeds, pds-targeted callback resolves identity and stores the session
		failResolve = false;
		writeState('pds-ok', savedState);
		const { session } = await finalizeAuthorization(
			new URLSearchParams({ iss: TEST_ISSUER, state: 'pds-ok', code: 'code-2' }),
		);
		expect(session.info.sub).toBe(TEST_DID);
		expect(session.info.aud).toBe(TEST_PDS);
		expect(resolveIdentity).toHaveBeenCalledTimes(2);
	});

	it('refuses redirects on authorization server requests', async () => {
		const stale = await makeSession({ expires_at: Date.now() - 1_000 });
		storeSession(TEST_DID, stale);

		mockFetch.mockImplementationOnce(async (input) => {
			expect(asRequest(input).redirect).toBe('manual');
			return new Response(null, { status: 307, headers: { location: 'https://other.example.com/token' } });
		});

		const err = await getSession(TEST_DID).catch((e) => e);
		expect(err).toBeInstanceOf(FetchResponseError);
		expect(err.status).toBe(307);
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it('throws FetchResponseError on non-JSON or malformed token responses', async () => {
		const stale = await makeSession({
			access: 'expired-tok',
			refresh: 'ref-1',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		mockFetch.mockImplementationOnce(async () => new Response('Bad Gateway', { status: 502 }));

		const err = await getSession(TEST_DID).catch((e) => e);
		expect(err).toBeInstanceOf(FetchResponseError);
		expect(err.status).toBe(502);

		mockFetch.mockImplementationOnce(async () =>
			Response.json({
				access_token: 'tok',
				token_type: 'Bearer',
				scope: 'atproto',
				sub: TEST_DID,
			}),
		);

		const malformedErr = await getSession(TEST_DID).catch((e) => e);
		expect(malformedErr).toBeInstanceOf(FetchResponseError);
		expect(malformedErr.status).toBe(200);
	});

	it('OAuthUserAgent proactively refreshes stale tokens and retries on 401 invalid_token', async () => {
		const stale = await makeSession({
			access: 'expired-tok',
			refresh: 'ref-1',
			expires_at: Date.now() - 1_000,
		});
		storeSession(TEST_DID, stale);

		const agent = new OAuthUserAgent(stale);
		const seenAuthHeaders: string[] = [];

		mockFetch.mockImplementation(async (input) => {
			const req = asRequest(input);
			if (req.url === `${TEST_ISSUER}/oauth/token`) {
				const tokenNum = seenAuthHeaders.length === 0 ? 'fresh-tok-1' : 'fresh-tok-2';
				return Response.json({
					access_token: tokenNum,
					refresh_token: 'ref-2',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			}

			const auth = req.headers.get('authorization')!;
			seenAuthHeaders.push(auth);

			if (auth === 'DPoP fresh-tok-1') {
				return new Response(null, {
					status: 401,
					headers: { 'www-authenticate': 'DPoP error="invalid_token"' },
				});
			}

			return Response.json({ ok: true });
		});

		const res = await agent.handle('/xrpc/com.example.test');
		expect(res.status).toBe(200);
		// proactively refreshed before ever hitting the PDS with expired-tok, then retried after 401
		expect(seenAuthHeaders).toEqual(['DPoP fresh-tok-1', 'DPoP fresh-tok-2']);
		expect(agent.session.token.access).toBe('fresh-tok-2');
	});

	it('OAuthUserAgent rebuilds its DPoP signer when adopting a reauthorized session with a new key', async () => {
		const initial = await makeSession({ access: 'tok-old' });
		storeSession(TEST_DID, initial);
		const agent = new OAuthUserAgent(initial);

		// another tab reauthorizes the same account with a brand-new DPoP key
		const reauthorized = await makeSession({ access: 'tok-new' });
		storeSession(TEST_DID, reauthorized);

		let seenJwkX: string | undefined;
		mockFetch.mockImplementationOnce(async (input) => {
			const header = decodeJwtSegment(asRequest(input).headers.get('dpop')!.split('.')[0]!);
			seenJwkX = header.jwk.x;
			return Response.json({ ok: true });
		});

		const res = await agent.handle('/xrpc/com.example.test');
		expect(res.status).toBe(200);
		expect(seenJwkX).toBe(reauthorized.dpopKey.x);
		expect(seenJwkX).not.toBe(initial.dpopKey.x);
	});

	it('sends client assertion on confidential signOut and accepts empty 200 OK revocation', async () => {
		const fetchClientAssertion = vi.fn(async ({ aud, createDpopProof }) => {
			const proof = await createDpopProof('https://app.example.com/api/cab');
			expect(proof.split('.')).toHaveLength(3);
			expect(aud).toBe(TEST_ISSUER);
			return {
				client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' as const,
				client_assertion: 'signed-assertion-jwt',
			};
		});

		configureOAuth({
			metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
			identityResolver,
			fetchClientAssertion,
			storageName: storagePrefix,
		});

		const session = await makeSession();
		storeSession(TEST_DID, session);

		let revokeBody = '';
		mockFetch.mockImplementationOnce(async (input) => {
			const req = asRequest(input);
			revokeBody = await req.text();
			// RFC 7009 §2.2: revocation returns 200 OK with empty body
			return new Response(null, { status: 200 });
		});

		await signOut(TEST_DID);

		expect(fetchClientAssertion).toHaveBeenCalledTimes(1);
		const params = new URLSearchParams(revokeBody);
		expect(params.get('token')).toBe('refresh-1');
		expect(params.get('client_assertion')).toBe('signed-assertion-jwt');
		expect(listStoredSessions()).toEqual([]);

		// verify deleteStoredSession also cleans up cleanly
		storeSession(TEST_DID, session);
		deleteStoredSession(TEST_DID);
		expect(listStoredSessions()).toEqual([]);
	});
});
