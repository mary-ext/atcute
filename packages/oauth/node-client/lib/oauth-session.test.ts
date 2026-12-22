import { afterEach, describe, expect, it, vi } from 'vitest';

import { PDS_URL, TEST_DID, createTestClient, invalidTokenResponse } from './_test-util/harness.ts';

const NEW_PDS_URL = 'https://new-pds.example.com';

afterEach(() => {
	vi.restoreAllMocks();
});

/** signs in, then has the PDS reject the first token */
const createRejectedSession = async (scheme?: string) => {
	const client = await createTestClient();
	const { session } = await client.login();

	const accepted: Request[] = [];
	client.server.onResource = (request) => {
		if (request.headers.get('authorization') === 'DPoP access-1') {
			return invalidTokenResponse(scheme);
		}

		accepted.push(request);
		return Response.json({ ok: true });
	};

	return { ...client, session, accepted };
};

/** same, but the account moves to another PDS right as that happens */
const createMovedSession = async () => {
	const client = await createRejectedSession();
	const reject = client.server.onResource!;

	client.server.onResource = async (request, proof) => {
		client.server.identity = { ...client.server.identity, pds: NEW_PDS_URL };
		client.server.prMetadata = { ...client.server.prMetadata, resource: NEW_PDS_URL };
		client.server.onResource = () => Response.json({ pds: 'new' });
		return await reject(request, proof);
	};

	return client;
};

describe('handle()', () => {
	it('sends a bound token along with the caller headers, which it leaves alone', async () => {
		const { server, login } = await createTestClient();
		const { session } = await login();
		const headers = new Headers({ 'x-custom': '1' });

		let request: Request | undefined;
		// the server has already checked the proof by the time this runs
		server.onResource = (req) => {
			request = req;
			return Response.json({ ok: true });
		};

		const response = await session.handle('/xrpc/com.example.test?a=1', { headers });

		expect(response.status).toBe(200);
		expect(request?.url).toBe(`${PDS_URL}/xrpc/com.example.test?a=1`);
		expect(request?.headers.get('authorization')).toBe('DPoP access-1');
		expect(request?.headers.get('x-custom')).toBe('1');
		expect([...headers.keys()]).toEqual(['x-custom']);
	});

	it.each(['https://other.example.com/blob', '//other.example.com/blob'])(
		'keeps credentials from the other origin in %s',
		async (url) => {
			const { server, login } = await createTestClient();
			const { session } = await login();

			let request: Request | undefined;
			server.onForeign = (req) => {
				request = req;
				return new Response('ok');
			};

			expect((await session.handle(url)).status).toBe(200);
			expect(request?.url).toBe('https://other.example.com/blob');
			expect(request?.headers.has('authorization')).toBe(false);
			expect(request?.headers.has('dpop')).toBe(false);
		},
	);

	it('signs with the new DPoP key after the account signs in again', async () => {
		const { server, login } = await createTestClient();
		const { session } = await login();

		const jkts: string[] = [];
		server.onResource = (_request, { jkt }) => {
			jkts.push(jkt);
			return Response.json({ ok: true });
		};

		await session.handle('/xrpc/com.example.test');
		await login();
		await session.handle('/xrpc/com.example.test');

		expect(new Set(jkts).size).toBe(2);
	});

	it('refuses a stored session that now belongs to another account', async () => {
		const { server, sessions, login } = await createTestClient();
		const { session } = await login();
		const stored = sessions.get(TEST_DID)!;
		sessions.set(TEST_DID, { ...stored, tokenSet: { ...stored.tokenSet, sub: 'did:web:other.example.com' } });
		server.onResource = () => Response.json({ ok: true });

		await expect(session.handle('/xrpc/com.example.test')).rejects.toThrow('stored session sub mismatch');
	});
});

describe('when the PDS rejects the token', () => {
	it.each(['DPoP', 'Bearer'])('refreshes once for concurrent requests, on a %s challenge', async (scheme) => {
		const { server, session } = await createRejectedSession(scheme);

		const responses = await Promise.all([
			session.handle('/xrpc/com.example.one'),
			session.handle('/xrpc/com.example.two'),
		]);

		expect(responses.map((response) => response.status)).toEqual([200, 200]);
		expect(server.refreshRequests).toHaveLength(1);
	});

	it('refreshes, but does not retry a request whose body was a stream', async () => {
		const { sessions, session, accepted } = await createRejectedSession();

		const response = await session.handle('/xrpc/com.atproto.repo.uploadBlob', {
			method: 'POST',
			body: new Blob(['blob-data']).stream(),
			// @ts-expect-error -- Node fetch requires duplex for ReadableStream bodies
			duplex: 'half',
		});

		expect(response.status).toBe(401);
		expect(accepted).toEqual([]);
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-2');
	});

	it('throws, keeping the session, when the refresh fails for a reason that does not invalidate it', async () => {
		const { server, sessions, session } = await createRejectedSession();
		server.onToken = () => Response.json({ error: 'server_error' }, { status: 500 });

		await expect(session.handle('/xrpc/com.example.test')).rejects.toThrow('server_error');
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-1');
	});

	it('hands back the rejection when the session was revoked', async () => {
		const { server, sessions, session } = await createRejectedSession();
		server.onToken = () => Response.json({ error: 'invalid_client' }, { status: 400 });

		expect((await session.handle('/xrpc/com.example.test')).status).toBe(401);
		expect(sessions.get(TEST_DID)).toBeUndefined();
	});

	it.each([
		[
			'a 401 for another reason',
			{ status: 401, headers: { 'WWW-Authenticate': 'DPoP error="insufficient_scope"' } },
		],
		['a 401 without a challenge', { status: 401 }],
		[
			'an invalid_token that is not a 401',
			{ status: 403, headers: { 'WWW-Authenticate': 'DPoP error="invalid_token"' } },
		],
	])('does not refresh on %s', async (_name, init) => {
		const { server, session } = await createRejectedSession();
		server.onResource = () => new Response(null, init);

		expect((await session.handle('/xrpc/com.example.test')).status).toBe(init.status);
		expect(server.refreshRequests).toEqual([]);
	});

	it('does not blame the token when the 401 came from a redirect to another origin', async () => {
		const { server, sessions, session } = await createRejectedSession();
		server.onResource = () => {
			const response = invalidTokenResponse('Bearer');
			Object.defineProperty(response, 'redirected', { value: true });
			Object.defineProperty(response, 'url', { value: 'https://cdn.example.com/presigned' });
			return response;
		};

		expect((await session.handle('/xrpc/com.atproto.sync.getBlob')).status).toBe(401);
		expect(server.refreshRequests).toEqual([]);
		expect(sessions.get(TEST_DID)).toBeDefined();
	});

	it('keeps a session that replaced the rejected one in the meantime', async () => {
		const { server, sessions, session, login } = await createRejectedSession();

		let requests = 0;
		server.onResource = async () => {
			if (++requests === 2) {
				await login();
			}
			return invalidTokenResponse();
		};

		expect((await session.handle('/xrpc/com.example.test')).status).toBe(401);
		expect(sessions.get(TEST_DID)?.tokenSet.access_token).toBe('access-3');
	});

	describe('and the account has moved to another PDS', () => {
		it('retries a relative path against the new one', async () => {
			const { server, session } = await createMovedSession();

			const response = await session.handle('/xrpc/com.example.test');

			expect(await response.json()).toEqual({ pds: 'new' });
			expect(server.requests.at(-1)).toBe(`${NEW_PDS_URL}/xrpc/com.example.test`);
		});

		it('keeps the new token from the old one', async () => {
			const { server, session } = await createMovedSession();
			let retried: Request | undefined;
			server.onForeign = (request) => {
				retried = request;
				return Response.json({ pds: 'old' });
			};

			await session.handle(`${PDS_URL}/xrpc/com.example.test`);

			expect(retried?.url).toBe(`${PDS_URL}/xrpc/com.example.test`);
			expect(retried?.headers.has('authorization')).toBe(false);
			expect(retried?.headers.has('dpop')).toBe(false);
		});
	});
});

describe('getTokenInfo()', () => {
	it('describes the token, refreshing only when asked to', async () => {
		const { server, sessions, login } = await createTestClient();
		const { session } = await login();

		const info = await session.getTokenInfo(false);
		expect(info).toMatchObject({ sub: TEST_DID, aud: PDS_URL, scope: 'atproto', expired: false });
		expect(info.expiresAt?.getTime()).toBe(sessions.get(TEST_DID)?.tokenSet.expires_at);
		expect(server.refreshRequests).toEqual([]);

		await session.getTokenInfo({ refresh: true });
		expect(server.refreshRequests).toHaveLength(1);
	});
});
