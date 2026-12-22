import { generateClientAssertionKey, generateDpopKey } from '@atcute/oauth-crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
	TEST_DID,
	createTestClient,
	createTokenResponse,
	holdTimeout,
	invalidTokenResponse,
} from './_test-util/harness.ts';
import { TokenRefreshError } from './errors.ts';
import type { StoredSession } from './types/sessions.ts';
import type { TokenSet } from './types/token-set.ts';
import type { LockFunction } from './utils/lock.ts';
import type { MemoryStore } from './utils/memory-store.ts';

/** how long a client without a lock waits for another process to store its rotation */
const CONCURRENT_REFRESH_DELAY = 1_000;

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const patchToken = (sessions: MemoryStore<string, StoredSession>, patch: Partial<TokenSet>): void => {
	const stored = sessions.get(TEST_DID)!;
	sessions.set(TEST_DID, { ...stored, tokenSet: { ...stored.tokenSet, ...patch } });
};

/** starts a refresh that fails, and waits until the client gives other processes time to store theirs */
const startLosingRefresh = async () => {
	const client = await createTestClient();
	await client.login();
	client.server.onToken = () => Response.json({ error: 'invalid_grant' }, { status: 400 });

	const wait = holdTimeout(CONCURRENT_REFRESH_DELAY);
	const refresh = client.oauth.restore(TEST_DID, { refresh: true });
	await wait.started;

	return { ...client, refresh, release: wait.release };
};

/** in-process lock, reporting which names are held */
const createLock = () => {
	const held = new Set<string>();
	const queues = new Map<string, Promise<unknown>>();

	const requestLock: LockFunction = async (name, fn) => {
		const run = async () => {
			held.add(name);
			try {
				return await fn();
			} finally {
				held.delete(name);
			}
		};

		const result = (queues.get(name) ?? Promise.resolve()).then(run, run);
		queues.set(name, result);
		return await result;
	};

	return { held, requestLock };
};

describe('staleness', () => {
	// tokens go stale at a random point within their last 40s to 10s, or a fifth of short lifetimes
	it.each([
		{ lifetime: 3600, random: 0, freshAt: 3590, staleAt: 3591 },
		{ lifetime: 3600, random: 1, freshAt: 3560, staleAt: 3561 },
		{ lifetime: 100, random: 0, freshAt: 95, staleAt: 96 },
		{ lifetime: 100, random: 1, freshAt: 80, staleAt: 81 },
	])(
		'a $lifetime s token goes stale after $freshAt s when the jitter is $random',
		async ({ lifetime, random, freshAt, staleAt }) => {
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.spyOn(Math, 'random').mockReturnValue(random);
			const { oauth, server, login } = await createTestClient();
			const issuedAt = Date.now();
			server.onToken = () => Response.json(createTokenResponse({ expires_in: lifetime }));
			await login();

			vi.setSystemTime(issuedAt + freshAt * 1_000);
			await oauth.restore(TEST_DID);
			expect(server.refreshRequests).toHaveLength(0);

			vi.setSystemTime(issuedAt + staleAt * 1_000);
			await oauth.restore(TEST_DID);
			expect(server.refreshRequests).toHaveLength(1);
		},
	);

	it('never applies to tokens without an expiry', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		patchToken(sessions, { expires_at: undefined });

		await oauth.restore(TEST_DID);
		expect(server.refreshRequests).toEqual([]);
	});

	it('is ignored when refreshing is turned off', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		patchToken(sessions, { expires_at: Date.now() - 1_000 });

		await oauth.restore(TEST_DID, { refresh: false });
		expect(server.refreshRequests).toEqual([]);
	});
});

describe('a failed refresh', () => {
	it('deletes the session when there is no refresh token', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		patchToken(sessions, { refresh_token: undefined });

		await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow('no refresh token available');
		expect(server.refreshRequests).toEqual([]);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});

	it('deletes the session when the server rejects the client', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		server.onToken = () => Response.json({ error: 'invalid_client' }, { status: 400 });

		await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow(TokenRefreshError);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});

	it.each([
		['the server errors', () => Response.json({ error: 'server_error' }, { status: 500 }), 'server_error'],
		[
			'the network is down',
			() => {
				throw new TypeError('network down');
			},
			'network down',
		],
	])('keeps the session when %s', async (_name, respond, message) => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		server.onToken = respond;

		await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow(message);
		expect(sessions.get(TEST_DID)?.tokenSet.refresh_token).toBe('refresh-1');
	});
});

describe('storing a refreshed session', () => {
	it('is skipped when the session was signed out meanwhile, revoking the new grant', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		// the response is only produced once the session is gone
		server.onToken = async () => {
			await oauth.revoke(TEST_DID);
		};
		// revoking makes the server forget the grant, but this refresh got there first
		server.onRevoke = () => new Response(null, { status: 200 });

		await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow('deleted during refresh');
		expect(sessions.get(TEST_DID)).toBeUndefined();
		expect(server.revoked).toEqual(['refresh-1', 'refresh-2']);
	});

	it.each([
		['revokes the new grant when that session has its own key', true],
		['keeps the new grant when that session shares its key', false],
	])('is skipped when another session took its place, and %s', async (_name, hasOwnKey) => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();

		const stored = sessions.get(TEST_DID)!;
		const replacement: StoredSession = {
			...stored,
			dpopKey: hasOwnKey ? await generateDpopKey() : stored.dpopKey,
			tokenSet: { ...stored.tokenSet, access_token: 'newer-access', refresh_token: 'newer-refresh' },
		};
		server.onToken = () => {
			sessions.set(TEST_DID, replacement);
		};

		await oauth.restore(TEST_DID, { refresh: true });
		expect(sessions.get(TEST_DID)).toEqual(replacement);
		expect(server.revoked).toEqual(hasOwnKey ? ['refresh-2'] : []);
	});

	it('revokes the new grant and deletes the spent one when the store fails', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		vi.spyOn(sessions, 'set').mockImplementation(() => {
			throw new Error('disk full');
		});

		await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow('disk full');
		expect(server.revoked).toEqual(['refresh-2']);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});

	it('reports every failure when the store cannot delete either', async () => {
		const { oauth, sessions, login } = await createTestClient();
		await login();
		const [full, stuck] = [new Error('disk full'), new Error('disk stuck')];
		vi.spyOn(sessions, 'set').mockImplementation(() => {
			throw full;
		});
		vi.spyOn(sessions, 'delete').mockImplementation(() => {
			throw stuck;
		});

		const err = await oauth.restore(TEST_DID, { refresh: true }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(AggregateError);
		expect(err).toHaveProperty('errors', [full, stuck]);
	});
});

describe('a refresh token spent elsewhere, without a lock', () => {
	it('adopts the session the other process stored', async () => {
		const { sessions, refresh, release } = await startLosingRefresh();
		patchToken(sessions, { access_token: 'peer-access', refresh_token: 'peer-refresh' });
		release();

		await expect(refresh).resolves.toBeDefined();
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('peer-access');
	});

	it('means the session was revoked if nothing changed', async () => {
		const { sessions, refresh, release } = await startLosingRefresh();
		release();

		await expect(refresh).rejects.toThrow(TokenRefreshError);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});
});

describe('requestLock', () => {
	it('has processes sharing a store refresh one after another', async () => {
		const { requestLock } = createLock();
		const keyset = [await generateClientAssertionKey('main')];
		const { oauth: first, server, sessions, login } = await createTestClient({ requestLock, keyset });
		const { oauth: second } = await createTestClient({ requestLock, keyset, server, sessions });
		await login();
		patchToken(sessions, { expires_at: Date.now() - 1_000 });

		await Promise.all([first.restore(TEST_DID), second.restore(TEST_DID)]);

		// the second finds the first one's result once it gets the lock
		expect(server.refreshRequests).toHaveLength(1);
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-2');
	});

	it('makes a spent refresh token final, without waiting for other processes', async () => {
		const { requestLock } = createLock();
		const { oauth, server, sessions, login } = await createTestClient({ requestLock });
		await login();
		server.onToken = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
		const setTimer = vi.spyOn(globalThis, 'setTimeout');

		await expect(oauth.restore(TEST_DID, { refresh: true })).rejects.toThrow(TokenRefreshError);
		expect(sessions.get(TEST_DID)).toBeUndefined();
		expect(setTimer.mock.calls.filter(([, delay]) => delay === CONCURRENT_REFRESH_DELAY)).toEqual([]);
	});

	it('is held while deleting a session the PDS rejected', async () => {
		const { held, requestLock } = createLock();
		const { server, sessions, login } = await createTestClient({ requestLock });
		const { session } = await login();
		server.onResource = () => invalidTokenResponse();

		let heldOnDelete: string[] | undefined;
		const remove = sessions.delete.bind(sessions);
		vi.spyOn(sessions, 'delete').mockImplementation((key) => {
			heldOnDelete = [...held];
			remove(key);
		});

		await session.handle('/xrpc/com.example.test');

		expect(sessions.get(TEST_DID)).toBeUndefined();
		expect(heldOnDelete).toHaveLength(1);
	});
});
