import { Client, ClientResponseError } from '@atcute/client';

import { describe, expect, it, vi } from 'vitest';

import { createJwt, createMockPds } from './_test-util/mock-pds.ts';
import { PasswordSession, type PasswordSessionLoginOptions } from './password-session.ts';

type MockPds = ReturnType<typeof createMockPds>;

const CREDENTIALS = { service: 'https://pds.example', identifier: 'user1.test', password: 'password' };

/** logs in, then forgets everything that happened while doing so */
const loggedIn = async (options?: Parameters<typeof createMockPds>[0]) => {
	const pds = createMockPds(options);
	const callbacks = {
		onUpdate: vi.fn(),
		onUpdateFailure: vi.fn(),
		onDelete: vi.fn(),
		onDeleteFailure: vi.fn(),
	};

	const session = await PasswordSession.login(
		{ ...CREDENTIALS, service: pds.service },
		{ fetch: pds.fetch, ...callbacks },
	);
	const rpc = new Client({ handler: session });

	callbacks.onUpdate.mockClear();
	pds.requests.length = 0;

	return { pds, session, rpc, callbacks, saved: session.session };
};

const getSession = (rpc: Client) => rpc.get('com.atproto.server.getSession');

/** lets background work which doesn't wait on anything real settle */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** ways a request can fail without telling whether the session is still good */
const TRANSIENT_FAILURES: [name: string, respond: () => Response | Promise<Response>][] = [
	['a server error', () => new Response(null, { status: 500 })],
	['a network error', () => Promise.reject(new TypeError('network error'))],
];

const login = (pds: MockPds, options?: PasswordSessionLoginOptions) => {
	return PasswordSession.login(CREDENTIALS, { fetch: pds.fetch, ...options });
};

describe('login()', () => {
	it('creates a session', async () => {
		const pds = createMockPds();
		const onUpdate = vi.fn();
		const session = await login(pds, { onUpdate });

		expect(session.did).toBe('did:plc:user1');
		expect(session.dispatchUrl).toBe(pds.service);
		expect(session.destroyed).toBe(false);
		expect(onUpdate).toHaveBeenCalledExactlyOnceWith(session.session);
		expect(onUpdate.mock.contexts[0]).toBe(session);

		await expect(getSession(new Client({ handler: session }))).resolves.toMatchObject({
			ok: true,
			data: { handle: 'user1.test' },
		});
	});

	it('forwards the auth factor code and allowTakendown', async () => {
		const pds = createMockPds();
		await PasswordSession.login(
			{ ...CREDENTIALS, code: '123456', allowTakendown: true },
			{ fetch: pds.fetch },
		);

		await expect(pds.requests[0]!.json()).resolves.toEqual({
			identifier: 'user1.test',
			password: 'password',
			authFactorToken: '123456',
			allowTakendown: true,
		});
	});

	it('sends requests to the PDS found in the DID document', async () => {
		const { pds, session, rpc } = await loggedIn({
			service: 'https://entryway.example',
			pdsEndpoint: 'https://shard.pds.example',
		});

		expect(session.session.pdsUri).toBe('https://shard.pds.example');
		expect(session.dispatchUrl).toBe('https://shard.pds.example');

		await getSession(rpc);
		expect(new URL(pds.requests[0]!.url).origin).toBe('https://shard.pds.example');
	});

	it('takes its credentials from a URL', async () => {
		const pds = createMockPds({ password: 'p@ss:word/1' });
		const url = new URL(pds.service);
		url.username = 'user1.test';
		url.password = 'p@ss:word/1';

		for (const input of [url, url.href]) {
			await expect(PasswordSession.login(input, { fetch: pds.fetch })).resolves.toBeInstanceOf(
				PasswordSession,
			);
		}
	});

	it.each([
		['a path', 'https://user1.test:password@pds.example/extra'],
		['a hash', 'https://user1.test:password@pds.example/#frag'],
		['a query', 'https://user1.test:password@pds.example/?q=1'],
		['no password', 'https://user1.test@pds.example/'],
		['no identifier', 'https://:password@pds.example/'],
	])('rejects a URL with %s', async (_name, url) => {
		const pds = createMockPds();

		await expect(PasswordSession.login(url, { fetch: pds.fetch })).rejects.toThrow(TypeError);
		expect(pds.requests).toEqual([]);
	});

	it('resumes a cached session if it still works', async () => {
		const { pds, saved } = await loggedIn();
		const session = await login(pds, { session: saved, refreshMetadata: false });

		expect(session.session).toEqual(saved);
		expect(pds.calls()).toEqual([]);
	});

	it('creates a new session if the cached one does not work', async () => {
		const { pds, saved } = await loggedIn();
		const session = await login(pds, { session: { ...saved, accessJwt: 'invalid', did: 'did:plc:fake' } });

		expect(session.did).toBe('did:plc:user1');
		expect(pds.calls()).toEqual(['createSession']);
	});
});

describe('resume()', () => {
	it('refreshes metadata in the background', async () => {
		const { pds, saved } = await loggedIn();
		pds.state.handle = 'renamed.test';

		const updated = Promise.withResolvers<unknown>();
		const session = await PasswordSession.resume(saved, { fetch: pds.fetch, onUpdate: updated.resolve });
		expect(session.session.handle).toBe('user1.test');

		await expect(updated.promise).resolves.toEqual({ ...saved, handle: 'renamed.test' });
		expect(session.session.handle).toBe('renamed.test');
		expect(pds.calls()).toEqual(['getSession']);
	});

	it('does not refresh metadata when told not to', async () => {
		const { pds, saved } = await loggedIn();
		await PasswordSession.resume(saved, { fetch: pds.fetch, refreshMetadata: false });

		// the request would've been sent by now
		expect(pds.calls()).toEqual([]);
	});

	it.each([
		...TRANSIENT_FAILURES,
		[
			'metadata of another account',
			() => Response.json({ did: 'did:plc:someone-else', handle: 'other.test', active: true }),
		] as const,
	])('ignores %s while refreshing metadata', async (_name, respond) => {
		const { pds, saved } = await loggedIn();
		pds.override('getSession', respond);

		const onUpdate = vi.fn();
		const session = await PasswordSession.resume(saved, { fetch: pds.fetch, onUpdate });
		await flush();

		expect(pds.calls()).toEqual(['getSession']);
		expect(session.session).toEqual(saved);
		expect(onUpdate).not.toHaveBeenCalled();
	});

	it('refreshes tokens first if they are about to expire', async () => {
		const { pds, saved } = await loggedIn({ accessTtlSeconds: 60 });
		const onUpdate = vi.fn();
		const session = await PasswordSession.resume(saved, { fetch: pds.fetch, onUpdate });

		expect(session.session.accessJwt).not.toBe(saved.accessJwt);
		expect(onUpdate).toHaveBeenCalledExactlyOnceWith(session.session);
		expect(pds.calls()).toEqual(['refreshSession']);
	});

	it.each(TRANSIENT_FAILURES)('keeps an expiring session after %s', async (_name, respond) => {
		const { pds, saved } = await loggedIn({ accessTtlSeconds: 60 });
		pds.override('refreshSession', respond);

		const onUpdateFailure = vi.fn();
		const session = await PasswordSession.resume(saved, { fetch: pds.fetch, onUpdateFailure });

		expect(session.session).toEqual(saved);
		expect(onUpdateFailure).toHaveBeenCalledOnce();
	});

	it('rejects a session which can no longer be refreshed', async () => {
		const { pds, saved } = await loggedIn({ accessTtlSeconds: 60 });
		pds.revokeByRefreshToken(saved.refreshJwt);

		const onDelete = vi.fn();
		await expect(PasswordSession.resume(saved, { fetch: pds.fetch, onDelete })).rejects.toThrow(
			ClientResponseError,
		);
		expect(onDelete).toHaveBeenCalledExactlyOnceWith(saved);
	});
});

describe('handle()', () => {
	it.each([
		['expired', undefined],
		['rejected', () => Response.json({ error: 'InvalidToken' }, { status: 401 })],
	])('refreshes and retries when the access token is %s', async (_name, rejectOnce) => {
		const { pds, session, rpc, callbacks, saved } = await loggedIn();

		if (rejectOnce !== undefined) {
			pds.override('getSession', () => {
				pds.override('getSession', undefined);
				return rejectOnce();
			});
		} else {
			pds.expireAccessToken(saved.accessJwt);
		}

		await expect(getSession(rpc)).resolves.toMatchObject({ ok: true });

		expect(pds.calls()).toEqual(['getSession', 'refreshSession', 'getSession']);
		expect(session.session.accessJwt).not.toBe(saved.accessJwt);
		expect(callbacks.onUpdate).toHaveBeenCalledExactlyOnceWith(session.session);
		// some servers leave out the email when refreshing
		expect(session.session.email).toBe('user@test.com');
	});

	it.each([
		['another error', () => Response.json({ error: 'InvalidRequest', message: 'bad' }, { status: 400 })],
		['a body that is not JSON', () => new Response('bad request', { status: 400 })],
		[
			'a body too large to be about the token',
			() => {
				const body = JSON.stringify({ error: 'ExpiredToken', message: 'x'.repeat(200) });
				const headers = { 'content-type': 'application/json', 'content-length': String(body.length) };
				return new Response(body, { status: 400, headers });
			},
		],
	])('does not refresh on a 400 with %s', async (_name, respond) => {
		const { pds, rpc } = await loggedIn();
		pds.override('getSession', respond);

		await expect(getSession(rpc)).resolves.toMatchObject({ ok: false, status: 400 });
		expect(pds.calls()).toEqual(['getSession']);
	});

	it('leaves requests with their own authorization alone', async () => {
		const { pds, session } = await loggedIn();
		const response = await session.handle('/xrpc/com.atproto.server.getSession', {
			headers: { authorization: 'Bearer custom-token' },
		});

		expect(response.status).toBe(400);
		expect(pds.requests).toHaveLength(1);
		expect(pds.requests[0]!.headers.get('authorization')).toBe('Bearer custom-token');
	});

	it.each(['https://other.example/x', '//other.example/x'])('sends no credentials to %s', async (url) => {
		const { pds, session } = await loggedIn();
		await session.handle(url, { headers: { 'x-test': 'yes' } });

		expect(pds.requests).toHaveLength(1);
		expect(pds.requests[0]!.url).toBe('https://other.example/x');
		expect(pds.requests[0]!.headers.get('authorization')).toBeNull();
		expect(pds.requests[0]!.headers.get('x-test')).toBe('yes');
	});

	it('refreshes once for concurrent requests', async () => {
		const { pds, rpc, saved } = await loggedIn();
		pds.expireAccessToken(saved.accessJwt);

		const responses = await Promise.all([getSession(rpc), getSession(rpc), getSession(rpc)]);

		expect(responses.every((response) => response.ok)).toBe(true);
		expect(pds.calls().filter((method) => method === 'refreshSession')).toHaveLength(1);
		expect(pds.calls()).toHaveLength(7);
	});

	it.each(TRANSIENT_FAILURES)('keeps the session when refreshing meets %s', async (_name, respond) => {
		const { pds, session, rpc, callbacks, saved } = await loggedIn();
		pds.expireAccessToken(saved.accessJwt);
		pds.override('refreshSession', respond);

		await expect(getSession(rpc)).resolves.toMatchObject({ ok: false, data: { error: 'ExpiredToken' } });

		expect(session.session).toEqual(saved);
		expect(callbacks.onUpdate).not.toHaveBeenCalled();
		expect(callbacks.onUpdateFailure).toHaveBeenCalledExactlyOnceWith(saved, expect.any(Error));

		// a later request gets another chance
		pds.override('refreshSession', undefined);
		await expect(getSession(rpc)).resolves.toMatchObject({ ok: true });
	});

	it('destroys the session when it can no longer be refreshed', async () => {
		const { pds, session, rpc, callbacks, saved } = await loggedIn();
		pds.expireAccessToken(saved.accessJwt);
		pds.revokeByRefreshToken(saved.refreshJwt);

		await expect(getSession(rpc)).resolves.toMatchObject({ ok: false });
		expect(session.destroyed).toBe(true);
		expect(callbacks.onDelete).toHaveBeenCalledExactlyOnceWith(saved);

		await expect(getSession(rpc)).rejects.toThrow(ClientResponseError);
	});

	it('destroys the session when refreshing gives another account', async () => {
		const { pds, session, callbacks } = await loggedIn();
		pds.state.did = 'did:plc:impostor';

		await expect(session.refresh()).rejects.toThrow(ClientResponseError);
		expect(session.destroyed).toBe(true);
		expect(callbacks.onDelete).toHaveBeenCalledOnce();
	});

	it.each([
		['its body is a stream', () => ({ method: 'POST', body: new Blob(['a']).stream(), duplex: 'half' })],
		[
			'it was aborted while refreshing',
			(pds: MockPds) => {
				const controller = new AbortController();
				pds.override('refreshSession', () => {
					controller.abort();
					pds.override('refreshSession', undefined);
					return pds.fetch(pds.requests.at(-1)!.clone());
				});

				return { signal: controller.signal };
			},
		],
	])('does not retry a request if %s', async (_name, createInit) => {
		const { pds, session, saved } = await loggedIn();
		pds.expireAccessToken(saved.accessJwt);
		pds.override('uploadBlob', () => Response.json({ error: 'ExpiredToken' }, { status: 400 }));

		const response = await session.handle('/xrpc/com.atproto.repo.uploadBlob', createInit(pds));

		expect(response.status).toBe(400);
		expect(session.session.accessJwt).not.toBe(saved.accessJwt);
		expect(pds.calls().filter((method) => method === 'uploadBlob')).toHaveLength(1);
	});
});

describe('logout()', () => {
	it('destroys the session', async () => {
		const { pds, session, rpc, callbacks, saved } = await loggedIn();
		await session.logout();

		expect(pds.calls()).toEqual(['deleteSession']);
		expect(pds.requests[0]!.headers.get('authorization')).toBe(`Bearer ${saved.refreshJwt}`);
		expect(callbacks.onDelete).toHaveBeenCalledExactlyOnceWith(saved);

		expect(session.destroyed).toBe(true);
		expect(() => session.session).toThrow('destroyed');
		expect(() => session.did).toThrow('destroyed');
		expect(() => session.dispatchUrl).toThrow('destroyed');
		await expect(getSession(rpc)).rejects.toThrow('destroyed');
	});

	it.each([
		[400, 'InvalidToken'],
		[400, 'ExpiredToken'],
		[401, 'AuthenticationFailed'],
	])('treats %i %s as already logged out', async (status, error) => {
		const { pds, session, callbacks } = await loggedIn();
		pds.override('deleteSession', () => Response.json({ error }, { status }));

		await session.logout();
		expect(session.destroyed).toBe(true);
		expect(callbacks.onDelete).toHaveBeenCalledOnce();
	});

	it.each(TRANSIENT_FAILURES)('keeps the session after %s', async (_name, respond) => {
		const { pds, session, callbacks, saved } = await loggedIn();
		pds.override('deleteSession', respond);

		await expect(session.logout()).rejects.toThrow();
		expect(session.destroyed).toBe(false);
		expect(callbacks.onDelete).not.toHaveBeenCalled();
		expect(callbacks.onDeleteFailure).toHaveBeenCalledExactlyOnceWith(saved, expect.any(Error));

		pds.override('deleteSession', undefined);
		await session.logout();
		expect(session.destroyed).toBe(true);
	});

	it('happens on disposal', async () => {
		const { session } = await loggedIn();
		{
			await using _session = session;
		}

		expect(session.destroyed).toBe(true);
	});
});

describe('delete()', () => {
	it('revokes a saved session', async () => {
		const { pds, saved } = await loggedIn();
		await PasswordSession.delete(saved, { fetch: pds.fetch });

		const expired = { ...saved, accessJwt: createJwt('at+jwt', { exp: 0 }) };
		await expect(PasswordSession.resume(expired, { fetch: pds.fetch })).rejects.toThrow(ClientResponseError);
	});
});
