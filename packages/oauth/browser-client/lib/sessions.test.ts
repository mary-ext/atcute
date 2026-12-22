import { assert, describe, expect, it, vi } from 'vitest';

import {
	CLIENT_ID,
	REDIRECT_URI,
	TEST_DID,
	TEST_ISSUER,
	asRequest,
	holdTimeout,
	makeSession,
	makeTokenResponse,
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

const env = useTestEnv();

/** starts a refresh that fails, and waits until it's waiting for another tab's rotation */
const startLosingRefresh = async () => {
	const stale = await makeSession({ expires_at: Date.now() - 1_000 });
	storeSession(TEST_DID, stale);
	env.mockFetch.mockImplementation(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));

	const reconcile = holdTimeout(2_000);
	const refresh = getSession(TEST_DID);
	await reconcile.started;

	const rotated = {
		value: { ...stale, token: { ...stale.token, access: 'peer-access', refresh: 'peer-ref' } },
		expiresAt: null,
		revision: Date.now() + 10_000,
	};

	return { refresh, rotated, release: reconcile.release };
};

/** starts a refresh of `ref-1` into `ref-2`, and waits until the server is about to respond */
const startGatedRefresh = async () => {
	const stale = await makeSession({ refresh: 'ref-1', expires_at: Date.now() - 1_000 });
	storeSession(TEST_DID, stale);

	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const revokedTokens: string[] = [];

	env.mockFetch.mockImplementation(async (input) => {
		const req = asRequest(input);
		switch (req.url) {
			case `${TEST_ISSUER}/oauth/token`: {
				entered.resolve();
				await gate.promise;
				return makeTokenResponse({ access_token: 'new-access', refresh_token: 'ref-2' });
			}
			case `${TEST_ISSUER}/oauth/revoke`: {
				revokedTokens.push(new URLSearchParams(await req.text()).get('token')!);
				return new Response(null, { status: 200 });
			}
		}
		throw new Error(`unexpected fetch: ${req.url}`);
	});

	const refresh = getSession(TEST_DID);
	await entered.promise;

	return { stale, refresh, release: () => gate.resolve(), revokedTokens };
};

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
					makeTokenResponse({ access_token: 'refreshed-tok', refresh_token: 'ref-2' }),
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
				return makeTokenResponse({ access_token: 'new-access' });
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
				return makeTokenResponse({ access_token: 'tok-2', refresh_token: 'ref-2' });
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
				return makeTokenResponse({ access_token: 'tok-2', refresh_token: 'ref-2' });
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

		describe('when the refresh token was already spent', () => {
			it('adopts a rotation as soon as another tab broadcasts it', async () => {
				const { refresh, rotated } = await startLosingRefresh();

				const peer = new BroadcastChannel(`${env.storagePrefix}:sync`);
				postChannelMessage(peer, {
					store: 'sessions',
					key: TEST_DID,
					envelope: rotated,
					revision: rotated.revision,
				});

				expect((await refresh).token.access).toBe('peer-access');
				peer.close();
			});

			it('finds a rotation that landed in storage without a broadcast', async () => {
				const { refresh, rotated, release } = await startLosingRefresh();

				env.localStore.setItem(`${env.storagePrefix}:sessions:${TEST_DID}`, JSON.stringify(rotated));
				release();

				expect((await refresh).token.access).toBe('peer-access');
			});

			it('fails every caller without retrying once the grant turns out revoked, until reauthorized', async () => {
				const { refresh, release } = await startLosingRefresh();
				const queued = [refresh, getSession(TEST_DID), getSession(TEST_DID)];
				release();

				const results = await Promise.allSettled(queued);
				results.push(...(await Promise.allSettled([getSession(TEST_DID)])));
				for (const result of results) {
					assert(result.status === 'rejected');
					expect(result.reason).toBeInstanceOf(TokenRefreshError);
					expect(result.reason).toMatchObject({ sub: TEST_DID, cause: expect.any(OAuthResponseError) });
				}
				expect(env.mockFetch).toHaveBeenCalledTimes(1);

				storeSession(TEST_DID, await makeSession({ expires_at: Date.now() - 1_000 }));
				env.mockFetch.mockImplementation(async () => makeTokenResponse({ access_token: 'reauth-access' }));
				expect((await getSession(TEST_DID)).token.access).toBe('reauth-access');
			});
		});

		it('propagates non-invalid_grant OAuth errors immediately without reconciling', async () => {
			const stale = await makeSession({ expires_at: Date.now() - 1_000 });
			storeSession(TEST_DID, stale);

			env.mockFetch.mockResolvedValueOnce(Response.json({ error: 'server_error' }, { status: 500 }));
			await expect(getSession(TEST_DID)).rejects.toThrow(OAuthResponseError);
		});

		it('does not resurrect a session signed out mid-refresh and revokes the newly minted token', async () => {
			const { refresh, release, revokedTokens } = await startGatedRefresh();

			const signOutPromise = signOut(TEST_DID);
			expect(getStoredSession(TEST_DID)).toBeUndefined();

			release();

			await expect(refresh).rejects.toThrow(TokenRefreshError);
			await signOutPromise;
			expect(getStoredSession(TEST_DID)).toBeUndefined();
			expect(revokedTokens.toSorted()).toEqual(['ref-1', 'ref-2']);
		});

		it.each([
			['revoking the new grant when that session has its own DPoP key', true],
			['keeping the new grant when that session shares its DPoP key', false],
		])('does not clobber a session replaced mid-refresh, %s', async (_name, hasOwnKey) => {
			const { stale, refresh, release, revokedTokens } = await startGatedRefresh();

			const replacement = await makeSession({ access: 'newer-access', refresh: 'newer-ref' });
			storeSession(TEST_DID, hasOwnKey ? replacement : { ...replacement, dpopKey: stale.dpopKey });
			release();

			expect((await refresh).token.access).toBe('newer-access');
			expect(getStoredSession(TEST_DID)?.token.access).toBe('newer-access');
			expect(revokedTokens).toEqual(hasOwnKey ? ['ref-2'] : []);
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
