import { generateClientAssertionKey } from '@atcute/oauth-crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ISSUER, TEST_DID, createTestClient, invalidTokenResponse } from './_test-util/harness.ts';
import {
	AuthMethodUnsatisfiableError,
	TokenInvalidError,
	TokenRefreshError,
	TokenRevokedError,
} from './errors.ts';
import type { SessionEvent } from './session-getter.ts';
import type { StoredSession } from './types/sessions.ts';

afterEach(() => {
	vi.restoreAllMocks();
});

/** stored data that doesn't have the shape of a session */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- testing corrupt stored data
const CORRUPT_SESSION = { tokenSet: null } as unknown as StoredSession;

const createMultiClient = async () => {
	let seq = 0;
	const client = await createTestClient({ createSessionId: () => `sid-${++seq}` });
	const { session: first } = await client.login();
	const { session: second } = await client.login();

	const events: SessionEvent[] = [];
	client.oauth.addEventListener((event) => events.push(event));

	return { ...client, first, second, events };
};

describe('single session per account', () => {
	it('is stored under the DID, and restored and revoked by it', async () => {
		const { oauth, server, sessions, login } = await createTestClient();

		const { session } = await login();
		expect(session).toMatchObject({ did: TEST_DID, sub: TEST_DID, sessionId: TEST_DID });
		expect(session.serverMetadata.issuer).toBe(ISSUER);
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-1');

		expect(await oauth.restore(TEST_DID)).toMatchObject({ did: TEST_DID, sessionId: TEST_DID });

		await oauth.revoke(TEST_DID);
		expect(sessions.get(TEST_DID)).toBeUndefined();
		expect(server.revoked).toEqual(['refresh-1']);
	});
});

describe('several sessions per account', () => {
	it('are stored and restored independently', async () => {
		const { oauth, server, sessions, first, second } = await createMultiClient();

		expect([first.sessionId, second.sessionId]).toEqual(['sid-1', 'sid-2']);
		expect(sessions.get('sid-1')?.tokenSet.access_token).toBe('access-1');
		expect(sessions.get('sid-2')?.tokenSet.access_token).toBe('access-2');
		expect((await oauth.restore('sid-1')).sessionId).toBe('sid-1');
		expect((await oauth.restore('sid-2')).sessionId).toBe('sid-2');
		expect(server.revoked).toEqual([]);
	});

	it.each([
		['revoke()', (client: Awaited<ReturnType<typeof createMultiClient>>) => client.oauth.revoke('sid-1')],
		['signOut()', (client: Awaited<ReturnType<typeof createMultiClient>>) => client.first.signOut()],
	])('%s only ends the one it was called for', async (_name, end) => {
		const client = await createMultiClient();

		await end(client);

		expect(client.server.revoked).toEqual(['refresh-1']);
		expect(client.sessions.get('sid-1')).toBeUndefined();
		expect(client.events).toEqual([
			{ type: 'deleted', sub: TEST_DID, sessionId: 'sid-1', cause: expect.any(TokenRevokedError) },
		]);
		expect(client.events[0]).toHaveProperty('cause.sessionId', 'sid-1');
		expect((await client.oauth.restore('sid-2')).sessionId).toBe('sid-2');
	});

	it('refreshes only the stale one', async () => {
		const { oauth, sessions, events } = await createMultiClient();
		const stored = sessions.get('sid-1')!;
		sessions.set('sid-1', { ...stored, tokenSet: { ...stored.tokenSet, expires_at: Date.now() - 1_000 } });

		await oauth.restore('sid-1');

		expect(sessions.get('sid-1')?.tokenSet.access_token).toBe('access-3');
		expect(sessions.get('sid-2')?.tokenSet.access_token).toBe('access-2');
		expect(events).toMatchObject([{ type: 'updated', sub: TEST_DID, sessionId: 'sid-1' }]);
	});

	it('deletes only the one whose token the PDS keeps rejecting', async () => {
		const { server, sessions, first, events } = await createMultiClient();
		server.onResource = () => invalidTokenResponse();

		const response = await first.handle('/xrpc/com.atproto.server.getSession');

		expect(response.status).toBe(401);
		expect(sessions.get('sid-1')).toBeUndefined();
		expect(sessions.get('sid-2')).toBeDefined();

		const deleted = events.find((event) => event.type === 'deleted');
		expect(deleted).toMatchObject({ sub: TEST_DID, sessionId: 'sid-1' });
		expect(deleted?.cause).toBeInstanceOf(TokenInvalidError);
		expect(deleted).toHaveProperty('cause.sessionId', 'sid-1');
	});
});

describe('events', () => {
	it('stop after unsubscribing by either means', async () => {
		const { oauth, login } = await createTestClient();
		const returned = vi.fn<(event: SessionEvent) => void>();
		const removed = vi.fn<(event: SessionEvent) => void>();
		const unsubscribe = oauth.addEventListener(returned);
		oauth.addEventListener(removed);

		await login();
		unsubscribe();
		oauth.removeEventListener(removed);
		await oauth.revoke(TEST_DID);

		expect(returned.mock.calls).toMatchObject([[{ type: 'updated' }]]);
		expect(removed.mock.calls).toMatchObject([[{ type: 'updated' }]]);
	});

	it('are isolated from a throwing listener', async () => {
		const { oauth, login } = await createTestClient();
		const listener = vi.fn<(event: SessionEvent) => void>();
		oauth.addEventListener(() => {
			throw new Error('listener failed');
		});
		oauth.addEventListener(listener);

		await login();

		expect(listener).toHaveBeenCalledOnce();
	});
});

describe('restore()', () => {
	it('reports a missing session without emitting an event', async () => {
		const { oauth } = await createTestClient();
		const listener = vi.fn<(event: SessionEvent) => void>();
		oauth.addEventListener(listener);

		const err = await oauth.restore('missing-id').catch((e: unknown) => e);

		expect(err).toBeInstanceOf(TokenRefreshError);
		expect(err).toHaveProperty('sessionId', 'missing-id');
		expect(listener).not.toHaveBeenCalled();
	});

	it('deletes a corrupt session', async () => {
		const { oauth, sessions } = await createTestClient();
		sessions.set(TEST_DID, CORRUPT_SESSION);

		await expect(oauth.restore(TEST_DID)).rejects.toThrow(TokenInvalidError);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});

	it('deletes a session whose client key has left the keyset', async () => {
		const { server, sessions, login } = await createTestClient();
		await login();

		const { oauth: rotated } = await createTestClient({
			server,
			sessions,
			keyset: [await generateClientAssertionKey('another-key')],
		});

		await expect(rotated.restore(TEST_DID)).rejects.toThrow(AuthMethodUnsatisfiableError);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});

	it('propagates store failures as they are', async () => {
		const { oauth, sessions } = await createTestClient();
		const failure = new Error('connection refused');
		vi.spyOn(sessions, 'get').mockImplementation(() => {
			throw failure;
		});

		await expect(oauth.restore(TEST_DID)).rejects.toBe(failure);
	});
});

describe('revoke()', () => {
	it('does nothing for a missing session', async () => {
		const { oauth, server } = await createTestClient();

		await expect(oauth.revoke('missing-session')).resolves.toBeUndefined();
		expect(server.requests).toEqual([]);
	});

	it('deletes a corrupt session', async () => {
		const { oauth, sessions } = await createTestClient();
		sessions.set('corrupt-session', CORRUPT_SESSION);

		await expect(oauth.revoke('corrupt-session')).resolves.toBeUndefined();
		expect(sessions.get('corrupt-session')).toBeUndefined();
	});

	it('ends the session locally even if the server cannot be reached', async () => {
		const { oauth, server, sessions, login } = await createTestClient();
		await login();
		server.onRevoke = () => {
			throw new TypeError('network down');
		};

		await expect(oauth.revoke(TEST_DID)).resolves.toBeUndefined();
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});
});

it('stops for an aborted signal', async () => {
	const { oauth, login } = await createTestClient();
	const { session } = await login();
	const signal = AbortSignal.abort(new Error('cancelled'));

	await expect(oauth.restore(TEST_DID, { signal })).rejects.toThrow('cancelled');
	await expect(oauth.revoke(TEST_DID, { signal })).rejects.toThrow('cancelled');
	await expect(oauth.callback(new URLSearchParams(), { signal })).rejects.toThrow('cancelled');
	await expect(session.getTokenInfo({ signal })).rejects.toThrow('cancelled');
});

it('keeps using the loopback client_id a session was created with after a scope change', async () => {
	const redirect_uris = ['http://127.0.0.1/callback'];
	const {
		server,
		sessions,
		oauth: v1,
		login,
	} = await createTestClient({
		publicMetadata: { redirect_uris, scope: 'atproto' },
	});
	await login();

	const { oauth: v2 } = await createTestClient({
		server,
		sessions,
		publicMetadata: { redirect_uris, scope: 'atproto transition:generic' },
	});
	const originalId = v1.metadata.client_id;
	expect(v2.metadata.client_id).not.toBe(originalId);

	await v2.restore(TEST_DID, { refresh: true });
	expect(sessions.get(TEST_DID)).toMatchObject({
		clientId: originalId,
		tokenSet: { access_token: 'access-2' },
	});

	await v2.revoke(TEST_DID);
	expect(
		[...server.tokenRequests, ...server.revokeRequests].map((params) => params.get('client_id')),
	).toEqual([originalId, originalId, originalId]);
});
