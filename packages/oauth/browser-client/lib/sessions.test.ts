import { describe, expect, it, vi } from 'vitest';

import {
	CLIENT_ID,
	REDIRECT_URI,
	TEST_DID,
	TEST_ISSUER,
	asRequest,
	makeSession,
	postChannelMessage,
	useTestEnv,
} from './_test-util/harness.ts';
import { configureOAuth } from './config.ts';
import { OAuthResponseError, TokenRefreshError } from './errors.ts';
import {
	deleteStoredSession,
	getSession,
	getStoredSession,
	listStoredSessions,
	signOut,
	storeSession,
} from './sessions.ts';
import type { Session } from './types.ts';

const env = useTestEnv();

describe('sessions', () => {
	describe('getStoredSession, storeSession, deleteStoredSession, listStoredSessions', () => {
		it('reads stale sessions synchronously without locking or refreshing', async () => {
			const stale = await makeSession({ access: 'stale-tok', expires_at: Date.now() - 10_000 });
			storeSession(TEST_DID, stale);

			const read = getStoredSession(TEST_DID);
			expect(read?.token.access).toBe('stale-tok');
			expect(env.lockManager.requestCount).toBe(0);
			expect(env.mockFetch).not.toHaveBeenCalled();

			deleteStoredSession(TEST_DID);
			expect(getStoredSession(TEST_DID)).toBeUndefined();
			expect(listStoredSessions()).toEqual([]);
		});

		it('calls onPersistError on quota failure while keeping the session usable in memory', async () => {
			const onPersistError = vi.fn();
			configureOAuth({
				metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
				identityResolver: env.identityResolver,
				storageName: env.storagePrefix,
				onPersistError,
			});

			const session = await makeSession();
			env.localStore.failWrites = true;
			storeSession(TEST_DID, session);

			expect(onPersistError).toHaveBeenCalledTimes(1);
			expect(onPersistError.mock.calls[0]?.[0]).toBe(TEST_DID);
			expect(listStoredSessions()).toEqual([TEST_DID]);
			expect((await getSession(TEST_DID)).token.access).toBe('access-1');
		});
	});

	describe('getSession', () => {
		it('uses lock-free fast path for usable tokens and refreshes within the 60s expiry buffer', async () => {
			vi.useFakeTimers();
			try {
				// expires_at undefined is always usable
				const timeless = await makeSession({ access: 'no-exp', expires_at: undefined });
				storeSession(TEST_DID, timeless);
				expect((await getSession(TEST_DID)).token.access).toBe('no-exp');
				expect(env.lockManager.requestCount).toBe(0);

				// exactly 60s remaining is still usable
				const boundary = await makeSession({ access: 'at-60s', expires_at: Date.now() + 60_000 });
				storeSession(TEST_DID, boundary);
				expect((await getSession(TEST_DID)).token.access).toBe('at-60s');
				expect(env.lockManager.requestCount).toBe(0);

				// 1ms past the 60s buffer triggers refresh
				vi.advanceTimersByTime(1);
				env.mockFetch.mockResolvedValueOnce(
					Response.json({
						access_token: 'refreshed-tok',
						refresh_token: 'ref-2',
						token_type: 'DPoP',
						scope: 'atproto',
						sub: TEST_DID,
						expires_in: 3600,
					}),
				);

				const refreshed = await getSession(TEST_DID);
				expect(refreshed.token.access).toBe('refreshed-tok');
				expect(env.lockManager.requestCount).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		});

		it('scopes Web Locks by storageName and coalesces concurrent refreshes', async () => {
			const stale = await makeSession({
				access: 'old-access',
				refresh: 'ref-1',
				expires_at: Date.now() - 1_000,
			});
			storeSession(TEST_DID, stale);

			let refreshCalls = 0;
			env.mockFetch.mockImplementation(async () => {
				refreshCalls++;
				await new Promise((r) => setTimeout(r, 20));
				return Response.json({
					access_token: 'new-access',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			});

			const [r1, r2, r3] = await Promise.all([
				getSession(TEST_DID),
				getSession(TEST_DID),
				getSession(TEST_DID),
			]);

			expect(refreshCalls).toBe(1);
			expect(env.lockManager.lastLockName).toBe(`${env.storagePrefix}:${TEST_DID}`);
			expect([r1.token.access, r2.token.access, r3.token.access]).toEqual([
				'new-access',
				'new-access',
				'new-access',
			]);
			expect(r1.token.refresh).toBe('ref-1');
		});

		it('coalesces concurrent callers rejecting the same staleAccessToken and fast-paths once rotated', async () => {
			const fresh = await makeSession({ access: 'tok-1', expires_at: Date.now() + 300_000 });
			storeSession(TEST_DID, fresh);

			let refreshCalls = 0;
			env.mockFetch.mockImplementation(async () => {
				refreshCalls++;
				await new Promise((r) => setTimeout(r, 20));
				return Response.json({
					access_token: 'tok-2',
					refresh_token: 'ref-2',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			});

			const [a, b] = await Promise.all([
				getSession(TEST_DID, { staleAccessToken: 'tok-1' }),
				getSession(TEST_DID, { staleAccessToken: 'tok-1' }),
			]);

			expect(refreshCalls).toBe(1);
			expect(a.token.access).toBe('tok-2');
			expect(b.token.access).toBe('tok-2');

			// late caller still passing the old staleAccessToken hits the lock-free fast path
			const lockCountBefore = env.lockManager.requestCount;
			const late = await getSession(TEST_DID, { staleAccessToken: 'tok-1' });
			expect(late.token.access).toBe('tok-2');
			expect(env.lockManager.requestCount).toBe(lockCountBefore);
		});

		it('honors AbortSignal immediately and while queued behind an active lock', async () => {
			const controller1 = new AbortController();
			controller1.abort(new Error('already cancelled'));
			await expect(getSession(TEST_DID, { signal: controller1.signal })).rejects.toThrow('already cancelled');

			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);

			const refreshGate = Promise.withResolvers<void>();
			const refreshEntered = Promise.withResolvers<void>();
			env.mockFetch.mockImplementationOnce(async () => {
				refreshEntered.resolve();
				await refreshGate.promise;
				return Response.json({
					access_token: 'tok-2',
					refresh_token: 'ref-2',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			});

			const first = getSession(TEST_DID);
			await refreshEntered.promise;

			const controller2 = new AbortController();
			const queued = getSession(TEST_DID, { signal: controller2.signal });
			controller2.abort(new Error('aborted waiting for lock'));

			await expect(queued).rejects.toThrow('aborted waiting for lock');
			refreshGate.resolve();
			expect((await first).token.access).toBe('tok-2');
		});

		it('only requires navigator.locks when a refresh is needed', async () => {
			vi.stubGlobal('navigator', {});

			const fresh = await makeSession({ access: 'usable-tok', expires_at: Date.now() + 300_000 });
			storeSession(TEST_DID, fresh);
			expect((await getSession(TEST_DID)).token.access).toBe('usable-tok');

			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);
			await expect(getSession(TEST_DID)).rejects.toThrow(
				'Web Locks API is unavailable, a secure context is required',
			);
		});

		it('throws TokenRefreshError when session is missing or deleted while waiting on lock', async () => {
			await expect(getSession(TEST_DID)).rejects.toThrow(TokenRefreshError);

			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();

			// hold the lock via an external lock request, delete the session before releasing
			const holder = env.lockManager.request(`${env.storagePrefix}:${TEST_DID}`, async () => {
				entered.resolve();
				await release.promise;
				deleteStoredSession(TEST_DID);
			});
			await entered.promise;

			const waiting = getSession(TEST_DID);
			release.resolve();
			await holder;

			await expect(waiting).rejects.toThrow(TokenRefreshError);
		});

		it('reconciles invalid_grant via BroadcastChannel and via final storage check on timeout', async () => {
			const stale = await makeSession({
				access: 'old-access',
				refresh: 'spent-ref',
				expires_at: Date.now() - 1_000,
			});
			storeSession(TEST_DID, stale);

			// case 1: another tab broadcasts a newer revision
			env.mockFetch.mockImplementationOnce(async () => {
				const peer = new BroadcastChannel(`${env.storagePrefix}:sync`);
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
					const rev = Date.now() + 10_000;
					postChannelMessage(peer, {
						store: 'sessions',
						key: TEST_DID,
						envelope: { value: rotated, expiresAt: null, revision: rev },
						revision: rev,
					});
					peer.close();
				}, 20);

				return Response.json({ error: 'invalid_grant' }, { status: 400 });
			});

			const reconciled = await getSession(TEST_DID);
			expect(reconciled.token.access).toBe('peer-access');

			// case 2: rotation landed in localStorage without a broadcast, found on reconcile timeout
			const stale2 = await makeSession({
				access: 'old-2',
				refresh: 'spent-2',
				expires_at: Date.now() - 1_000,
			});
			storeSession(TEST_DID, stale2);

			vi.useFakeTimers();
			try {
				const fetchDone = Promise.withResolvers<void>();
				env.mockFetch.mockImplementationOnce(async () => {
					fetchDone.resolve();
					return Response.json({ error: 'invalid_grant' }, { status: 400 });
				});

				const promise = getSession(TEST_DID);
				await fetchDone.promise;
				await vi.advanceTimersByTimeAsync(500);

				const silent: Session = {
					...stale2,
					token: { ...stale2.token, access: 'silent-access', refresh: 'silent-ref' },
				};
				env.localStore.setItem(
					`${env.storagePrefix}:sessions:${TEST_DID}`,
					JSON.stringify({ value: silent, expiresAt: null, revision: Date.now() + 20_000 }),
				);

				await vi.advanceTimersByTimeAsync(1_500);
				expect((await promise).token.access).toBe('silent-access');
			} finally {
				vi.useRealTimers();
			}
		});

		it('throws TokenRefreshError with cause after reconcile timeout when invalid_grant is a genuine revocation', async () => {
			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);

			vi.useFakeTimers();
			try {
				const fetchDone = Promise.withResolvers<void>();
				env.mockFetch.mockImplementationOnce(async () => {
					fetchDone.resolve();
					return Response.json({ error: 'invalid_grant' }, { status: 400 });
				});

				const promise = getSession(TEST_DID);
				// attach rejection handler before advancing timers so Node doesn't warn about unhandled rejection
				const caught = promise.catch((err) => err);
				await fetchDone.promise;
				await vi.advanceTimersByTimeAsync(2_000);

				const err = await caught;
				expect(err).toBeInstanceOf(TokenRefreshError);
				expect(err.sub).toBe(TEST_DID);
				expect(err.cause).toBeInstanceOf(OAuthResponseError);
			} finally {
				vi.useRealTimers();
			}
		});

		it('fails queued and later callers without refreshing again once a grant is revoked, until reauthorized', async () => {
			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);

			vi.useFakeTimers();
			try {
				const fetchDone = Promise.withResolvers<void>();
				env.mockFetch.mockImplementation(async () => {
					fetchDone.resolve();
					return Response.json({ error: 'invalid_grant' }, { status: 400 });
				});

				const caught = Promise.all(
					Array.from({ length: 3 }, () => getSession(TEST_DID).catch((err: unknown) => err)),
				);
				await fetchDone.promise;
				// enough for a single reconcile wait
				await vi.advanceTimersByTimeAsync(2_000);

				const errors = [...(await caught), await getSession(TEST_DID).catch((err: unknown) => err)];
				for (const err of errors) {
					expect(err).toBeInstanceOf(TokenRefreshError);
					expect(err).toHaveProperty('cause', expect.any(OAuthResponseError));
				}
				expect(env.mockFetch).toHaveBeenCalledTimes(1);

				storeSession(TEST_DID, await makeSession({ expires_at: Date.now() - 1_000 }));
				env.mockFetch.mockImplementation(async () =>
					Response.json({
						access_token: 'reauth-access',
						refresh_token: 'reauth-ref',
						token_type: 'DPoP',
						scope: 'atproto',
						sub: TEST_DID,
						expires_in: 3600,
					}),
				);
				expect((await getSession(TEST_DID)).token.access).toBe('reauth-access');
			} finally {
				vi.useRealTimers();
			}
		});

		it('propagates non-invalid_grant OAuth errors immediately without reconciling', async () => {
			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);

			env.mockFetch.mockResolvedValueOnce(Response.json({ error: 'server_error' }, { status: 500 }));
			await expect(getSession(TEST_DID)).rejects.toThrow(OAuthResponseError);
		});

		it('does not resurrect a session signed out mid-refresh and revokes the newly minted token', async () => {
			const stale = await makeSession({
				access: 'old-access',
				refresh: 'ref-1',
				expires_at: Date.now() - 1_000,
			});
			storeSession(TEST_DID, stale);

			const refreshEntered = Promise.withResolvers<void>();
			const tokenGate = Promise.withResolvers<void>();
			const revokedTokens: string[] = [];

			env.mockFetch.mockImplementation(async (input) => {
				const req = asRequest(input);
				if (req.url === `${TEST_ISSUER}/oauth/token`) {
					refreshEntered.resolve();
					await tokenGate.promise;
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
					const token = new URLSearchParams(await req.text()).get('token');
					if (token !== null) {
						revokedTokens.push(token);
					}
					return new Response(null, { status: 200 });
				}
				throw new Error(`unexpected fetch: ${req.url}`);
			});

			const refreshPromise = getSession(TEST_DID);
			await refreshEntered.promise;

			const signOutPromise = signOut(TEST_DID);
			expect(getStoredSession(TEST_DID)).toBeUndefined();

			tokenGate.resolve();

			await expect(refreshPromise).rejects.toThrow(TokenRefreshError);
			await signOutPromise;
			expect(getStoredSession(TEST_DID)).toBeUndefined();
			expect(revokedTokens.toSorted()).toEqual(['ref-1', 'ref-2']);
		});

		it('does not clobber a session replaced mid-refresh, revoking only if the DPoP key changed', async () => {
			// case 1: reauthorization with a different DPoP key -> revokes our superseded token
			const stale1 = await makeSession({ access: 'old-1', refresh: 'ref-1', expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale1);

			const entered1 = Promise.withResolvers<void>();
			const gate1 = Promise.withResolvers<void>();
			const revokedTokens: string[] = [];

			env.mockFetch.mockImplementation(async (input) => {
				const req = asRequest(input);
				if (req.url === `${TEST_ISSUER}/oauth/token`) {
					entered1.resolve();
					await gate1.promise;
					return Response.json({
						access_token: 'superseded-access',
						refresh_token: 'superseded-ref',
						token_type: 'DPoP',
						scope: 'atproto',
						sub: TEST_DID,
						expires_in: 3600,
					});
				}
				if (req.url === `${TEST_ISSUER}/oauth/revoke`) {
					const token = new URLSearchParams(await req.text()).get('token');
					if (token !== null) {
						revokedTokens.push(token);
					}
					return new Response(null, { status: 200 });
				}
				throw new Error(`unexpected fetch: ${req.url}`);
			});

			const p1 = getSession(TEST_DID);
			await entered1.promise;

			const reauthorized = await makeSession({ access: 'reauth-access', refresh: 'reauth-ref' });
			storeSession(TEST_DID, reauthorized);

			gate1.resolve();
			const res1 = await p1;
			expect(res1.token.access).toBe('reauth-access');
			expect(getStoredSession(TEST_DID)?.token.access).toBe('reauth-access');
			expect(revokedTokens).toEqual(['superseded-ref']);

			// case 2: replaced mid-refresh with the SAME DPoP key -> does NOT revoke
			revokedTokens.length = 0;
			const stale2 = await makeSession({ access: 'old-2', refresh: 'ref-2', expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale2);

			const entered2 = Promise.withResolvers<void>();
			const gate2 = Promise.withResolvers<void>();
			env.mockFetch.mockImplementationOnce(async () => {
				entered2.resolve();
				await gate2.promise;
				return Response.json({
					access_token: 'raced-access',
					refresh_token: 'raced-ref',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
					expires_in: 3600,
				});
			});

			const p2 = getSession(TEST_DID);
			await entered2.promise;

			storeSession(TEST_DID, {
				...stale2,
				token: { ...stale2.token, access: 'same-key-newer', expires_at: Date.now() + 300_000 },
			});

			gate2.resolve();
			const res2 = await p2;
			expect(res2.token.access).toBe('same-key-newer');
			expect(revokedTokens).toEqual([]);
		});
	});

	describe('signOut', () => {
		it('no-ops when absent and falls back to revoking access token when refresh token is absent', async () => {
			await signOut(TEST_DID);
			expect(env.mockFetch).not.toHaveBeenCalled();

			const noRefresh = await makeSession({ access: 'access-only', refresh: undefined });
			storeSession(TEST_DID, noRefresh);

			let revokedToken: string | null = null;
			env.mockFetch.mockImplementationOnce(async (input) => {
				revokedToken = new URLSearchParams(await asRequest(input).text()).get('token');
				return new Response(null, { status: 200 });
			});

			await signOut(TEST_DID);
			expect(revokedToken).toBe('access-only');
			expect(getStoredSession(TEST_DID)).toBeUndefined();
		});
	});
});
