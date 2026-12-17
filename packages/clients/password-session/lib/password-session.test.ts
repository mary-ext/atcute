import { Client, ClientResponseError, ok } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { toBase64Url } from '@atcute/multibase';
import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it, vi } from 'vitest';

import { PasswordSession, type PasswordSessionData } from './password-session.ts';

// #region mock PDS

interface MockSessionRecord {
	accessJwt: string;
	refreshJwt: string;
	expired: boolean;
}

interface MockPdsOptions {
	service?: string;
	did?: Did;
	handle?: string;
	password?: string;
	email?: string;
	pdsEndpoint?: string;
	accessTtlSeconds?: number;
}

const encodeJwtPart = (data: unknown): string => toBase64Url(encodeUtf8(JSON.stringify(data)));

const createJwt = (typ: 'at+jwt' | 'refresh+jwt', payload: Record<string, unknown>): string => {
	const header = encodeJwtPart({ alg: 'HS256', typ });
	const body = encodeJwtPart(payload);
	return `${header}.${body}.sig`;
};

const readBearer = (request: Request): string | null => {
	const auth = request.headers.get('authorization');
	if (!auth || !auth.startsWith('Bearer ')) {
		return null;
	}
	return auth.slice('Bearer '.length);
};

const createMockPds = (options: MockPdsOptions = {}) => {
	const service = options.service ?? 'https://pds.example';
	const defaultDid: Did = 'did:plc:user1';
	const state = {
		did: options.did ?? defaultDid,
		handle: options.handle ?? 'user1.test',
		password: options.password ?? 'password',
		email: options.email ?? 'user@test.com',
		emailConfirmed: true,
		emailAuthFactor: false,
		active: true,
		pdsEndpoint: options.pdsEndpoint,
		accessTtlSeconds: options.accessTtlSeconds ?? 3_600,
	};

	let seq = 0;
	const sessions = new Map<string, MockSessionRecord>();
	const byRefresh = new Map<string, MockSessionRecord>();
	const revokedRefresh = new Set<string>();

	const buildDidDoc = () => {
		if (!state.pdsEndpoint) {
			return undefined;
		}
		return {
			id: state.did,
			service: [
				{
					id: '#atproto_pds',
					type: 'AtprotoPersonalDataServer',
					serviceEndpoint: state.pdsEndpoint,
				},
			],
		};
	};

	const issueSession = (): MockSessionRecord => {
		const id = ++seq;
		const now = Math.floor(Date.now() / 1_000);
		const record: MockSessionRecord = {
			accessJwt: createJwt('at+jwt', {
				scope: 'com.atproto.access',
				sub: state.did,
				aud: 'did:web:pds.example',
				iat: now,
				exp: now + state.accessTtlSeconds,
				jti: `acc-${id}`,
			}),
			refreshJwt: createJwt('refresh+jwt', {
				scope: 'com.atproto.refresh',
				sub: state.did,
				aud: 'did:web:pds.example',
				iat: now,
				exp: now + 86_400,
				jti: `ref-${id}`,
			}),
			expired: false,
		};

		sessions.set(record.accessJwt, record);
		byRefresh.set(record.refreshJwt, record);
		return record;
	};

	const revokeRefresh = (refreshJwt: string) => {
		byRefresh.delete(refreshJwt);
		revokedRefresh.add(refreshJwt);
	};

	const handler: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		switch (`${request.method} ${url.pathname}`) {
			case 'POST /xrpc/com.atproto.server.createSession': {
				const raw: unknown = await request.json();
				const body = typeof raw === 'object' && raw !== null ? raw : {};
				const identifier = 'identifier' in body ? body.identifier : undefined;
				const password = 'password' in body ? body.password : undefined;

				if ((identifier !== state.handle && identifier !== state.did) || password !== state.password) {
					return Response.json(
						{ error: 'AuthenticationRequired', message: 'Invalid identifier or password' },
						{ status: 401 },
					);
				}

				const record = issueSession();
				return Response.json({
					did: state.did,
					handle: state.handle,
					email: state.email,
					emailConfirmed: state.emailConfirmed,
					emailAuthFactor: state.emailAuthFactor,
					active: state.active,
					didDoc: buildDidDoc(),
					accessJwt: record.accessJwt,
					refreshJwt: record.refreshJwt,
				});
			}

			case 'GET /xrpc/com.atproto.server.getSession': {
				const token = readBearer(request);
				if (!token) {
					return Response.json({ error: 'AuthMissing' }, { status: 401 });
				}

				const record = sessions.get(token);
				if (!record) {
					return Response.json(
						{ error: 'InvalidToken', message: 'Token could not be verified' },
						{ status: 400 },
					);
				}
				if (record.expired) {
					const payload = JSON.stringify({ error: 'ExpiredToken', message: 'Token has expired' });
					return new Response(payload, {
						status: 400,
						headers: {
							'content-type': 'application/json',
							'content-length': String(payload.length),
						},
					});
				}

				return Response.json({
					did: state.did,
					handle: state.handle,
					email: state.email,
					emailConfirmed: state.emailConfirmed,
					emailAuthFactor: state.emailAuthFactor,
					active: state.active,
					didDoc: buildDidDoc(),
				});
			}

			case 'POST /xrpc/com.atproto.server.refreshSession': {
				const token = readBearer(request);
				if (!token) {
					return Response.json({ error: 'AuthMissing' }, { status: 401 });
				}

				const record = byRefresh.get(token);
				if (!record) {
					if (revokedRefresh.has(token)) {
						return Response.json(
							{ error: 'ExpiredToken', message: 'Token has been revoked' },
							{ status: 400 },
						);
					}
					return Response.json(
						{ error: 'InvalidToken', message: 'Token could not be verified' },
						{ status: 400 },
					);
				}

				revokeRefresh(record.refreshJwt);
				const next = issueSession();
				return Response.json({
					did: state.did,
					handle: state.handle,
					active: state.active,
					didDoc: buildDidDoc(),
					accessJwt: next.accessJwt,
					refreshJwt: next.refreshJwt,
				});
			}

			case 'POST /xrpc/com.atproto.server.deleteSession': {
				const token = readBearer(request);
				if (!token) {
					return Response.json({ error: 'AuthMissing' }, { status: 401 });
				}

				const record = byRefresh.get(token);
				if (!record) {
					// @atproto/pds revokeRefreshToken is idempotent for already-revoked tokens
					if (revokedRefresh.has(token)) {
						return new Response(null, { status: 200 });
					}
					return Response.json(
						{ error: 'InvalidToken', message: 'Token could not be verified' },
						{ status: 400 },
					);
				}

				revokeRefresh(record.refreshJwt);
				return new Response(null, { status: 200 });
			}

			default: {
				return Response.json({ error: 'MethodNotImplemented', message: url.pathname }, { status: 501 });
			}
		}
	};

	const fetchMock = vi.fn<typeof fetch>(handler);

	return {
		service,
		state,
		fetch: fetchMock,
		defaultFetch: handler,
		expireAccessToken: (accessJwt: string) => {
			const record = sessions.get(accessJwt);
			if (record) {
				record.expired = true;
			}
		},
		revokeByRefreshToken: (refreshJwt: string) => {
			if (byRefresh.has(refreshJwt)) {
				revokeRefresh(refreshJwt);
			}
		},
	};
};

// #endregion

describe('PasswordSession', () => {
	// #region login

	describe('login', () => {
		it('logs in via credentials and calls onUpdate with session context', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate },
			);
			const rpc = new Client({ handler: session });

			expect(onUpdate).toHaveBeenCalledOnce();
			expect(onUpdate.mock.contexts[0]).toBe(session);
			expect(session.destroyed).toBe(false);
			expect(session.did).toBe('did:plc:user1');
			expect(session.dispatchUrl).toBe(pds.service);

			const info = await ok(rpc.get('com.atproto.server.getSession'));
			expect(info.handle).toBe('user1.test');
		});

		it('forwards optional auth factor code and allowTakendown', async () => {
			const pds = createMockPds();

			await PasswordSession.login(
				{
					service: pds.service,
					identifier: 'user1.test',
					password: 'password',
					code: '123456',
					allowTakendown: true,
				},
				{ fetch: pds.fetch },
			);

			const [input, init] = pds.fetch.mock.calls[0]!;
			const req = new Request(input, init);
			expect(await req.json()).toEqual({
				identifier: 'user1.test',
				password: 'password',
				authFactorToken: '123456',
				allowTakendown: true,
			});
		});

		it('routes requests through pdsUri derived from didDoc', async () => {
			const pds = createMockPds({
				service: 'https://entryway.example',
				pdsEndpoint: 'https://shard.pds.example',
			});

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const rpc = new Client({ handler: session });

			expect(session.session.pdsUri).toBe('https://shard.pds.example');
			expect(session.dispatchUrl).toBe('https://shard.pds.example');

			pds.fetch.mockClear();
			await ok(rpc.get('com.atproto.server.getSession'));

			const [input] = pds.fetch.mock.calls[0]!;
			expect(new URL(new Request(input).url).origin).toBe('https://shard.pds.example');
		});

		it('logs in with URL shorthand (string, URL, and percent-encoded credentials)', async () => {
			const pds = createMockPds({ password: 'p@ss:word/1' });
			const url = new URL(pds.service);
			url.username = 'user1.test';
			url.password = 'p@ss:word/1';

			{
				const session = await PasswordSession.login(url.href, { fetch: pds.fetch });
				const rpc = new Client({ handler: session });

				expect(session.destroyed).toBe(false);
				await expect(ok(rpc.get('com.atproto.server.getSession'))).resolves.toBeDefined();
			}

			{
				const session = await PasswordSession.login(url, { fetch: pds.fetch });
				expect(session.destroyed).toBe(false);
			}
		});

		it('rejects malformed login URLs', async () => {
			const pds = createMockPds();

			await expect(
				PasswordSession.login('https://user1.test:password@pds.example/extra', { fetch: pds.fetch }),
			).rejects.toThrow(TypeError);

			await expect(
				PasswordSession.login('https://user1.test:password@pds.example/#frag', { fetch: pds.fetch }),
			).rejects.toThrow(TypeError);

			await expect(
				PasswordSession.login('https://user1.test:password@pds.example/?q=1', { fetch: pds.fetch }),
			).rejects.toThrow(TypeError);

			await expect(
				PasswordSession.login('https://user1.test@pds.example/', { fetch: pds.fetch }),
			).rejects.toThrow(TypeError);

			await expect(
				PasswordSession.login('https://:password@pds.example/', { fetch: pds.fetch }),
			).rejects.toThrow(TypeError);
		});

		it('resumes a valid cached session instead of calling createSession', async () => {
			const pds = createMockPds();
			const initial = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);

			pds.fetch.mockClear();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ session: initial.session, fetch: pds.fetch },
			);

			expect(session.destroyed).toBe(false);
			const urls = pds.fetch.mock.calls.map(([input]) => new Request(input).url);
			expect(urls.some((u) => u.includes('createSession'))).toBe(false);
		});

		it('falls back to fresh login when cached session is invalid', async () => {
			const pds = createMockPds();
			const invalidSession: PasswordSessionData = {
				service: pds.service,
				accessJwt: 'invalid',
				refreshJwt: 'invalid',
				handle: 'user1.test',
				did: 'did:plc:fake',
				active: true,
			};

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ session: invalidSession, fetch: pds.fetch },
			);

			expect(session.destroyed).toBe(false);
			expect(session.did).toBe('did:plc:user1');
		});
	});

	// #endregion

	// #region resume

	describe('resume', () => {
		it('returns immediately for valid access token and updates metadata in background', async () => {
			const pds = createMockPds();
			const initial = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const saved = initial.session;

			pds.state.handle = 'renamed.test';
			pds.fetch.mockClear();

			let updated!: PasswordSessionData;
			const { promise: metadataReady, resolve } = Promise.withResolvers<void>();

			const resumed = await PasswordSession.resume(saved, {
				fetch: pds.fetch,
				onUpdate(data) {
					updated = data;
					resolve();
				},
			});

			expect(resumed.destroyed).toBe(false);
			await metadataReady;

			expect(pds.fetch).toHaveBeenCalledOnce();
			expect(new Request(pds.fetch.mock.calls[0]![0]).url).toContain('/xrpc/com.atproto.server.getSession');
			expect(updated.handle).toBe('renamed.test');
			expect(resumed.session.handle).toBe('renamed.test');
		});

		it('skips background metadata fetch when refreshMetadata is false', async () => {
			const pds = createMockPds();
			const initial = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const saved = initial.session;

			pds.fetch.mockClear();
			const onUpdate = vi.fn();

			const resumed = await PasswordSession.resume(saved, {
				fetch: pds.fetch,
				onUpdate,
				refreshMetadata: false,
			});

			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(resumed.destroyed).toBe(false);
			expect(pds.fetch).not.toHaveBeenCalled();
			expect(onUpdate).not.toHaveBeenCalled();
		});

		it('ignores background metadata errors and DID mismatches', async () => {
			const pds = createMockPds();
			const initial = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const saved = initial.session;

			// background getSession fails
			{
				const onUpdate = vi.fn();
				const failFetch = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('offline')));

				const session = await PasswordSession.resume(saved, { fetch: failFetch, onUpdate });
				await new Promise((resolve) => setTimeout(resolve, 0));

				expect(session.destroyed).toBe(false);
				expect(onUpdate).not.toHaveBeenCalled();
			}

			// background getSession returns a different DID
			{
				const onUpdate = vi.fn();
				const mismatchFetch = vi.fn<typeof fetch>(() =>
					Promise.resolve(
						Response.json({
							did: 'did:plc:someone-else',
							handle: 'other.test',
							active: true,
						}),
					),
				);

				const session = await PasswordSession.resume(saved, { fetch: mismatchFetch, onUpdate });
				await new Promise((resolve) => setTimeout(resolve, 0));

				expect(session.did).toBe('did:plc:user1');
				expect(onUpdate).not.toHaveBeenCalled();
			}
		});

		it('refreshes synchronously when access token is expired or expiring soon', async () => {
			const pds = createMockPds({ accessTtlSeconds: 60 });
			const initial = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const saved = initial.session;

			pds.state.accessTtlSeconds = 3_600;
			pds.fetch.mockClear();
			const onUpdate = vi.fn();

			const resumed = await PasswordSession.resume(saved, { fetch: pds.fetch, onUpdate });

			expect(resumed.destroyed).toBe(false);
			expect(resumed.session.accessJwt).not.toBe(saved.accessJwt);
			expect(onUpdate).toHaveBeenCalledOnce();
			expect(new Request(pds.fetch.mock.calls[0]![0]).url).toContain(
				'/xrpc/com.atproto.server.refreshSession',
			);
		});

		it('throws and destroys session when synchronous refresh is permanently rejected', async () => {
			const pds = createMockPds({ accessTtlSeconds: 60 });
			const initial = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const saved = initial.session;

			pds.revokeByRefreshToken(saved.refreshJwt);
			const onDelete = vi.fn();

			await expect(PasswordSession.resume(saved, { fetch: pds.fetch, onDelete })).rejects.toBeInstanceOf(
				ClientResponseError,
			);

			expect(onDelete).toHaveBeenCalledOnce();
		});
	});

	// #endregion

	// #region refresh and request handling

	describe('request handling and refresh', () => {
		it('refreshes and retries on 400 ExpiredToken', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate },
			);
			const rpc = new Client({ handler: session });

			onUpdate.mockClear();
			const originalJwt = session.session.accessJwt;
			pds.expireAccessToken(originalJwt);

			await ok(rpc.get('com.atproto.server.getSession'));

			expect(onUpdate).toHaveBeenCalledOnce();
			expect(session.session.accessJwt).not.toBe(originalJwt);
			// refreshSession may omit email (e.g. cocoon); existing session metadata should be preserved
			expect(session.session.email).toBe('user@test.com');
		});

		it('refreshes and retries on 401', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate },
			);
			const rpc = new Client({ handler: session });

			onUpdate.mockClear();
			const originalJwt = session.session.accessJwt;

			pds.fetch.mockResolvedValueOnce(Response.json({ error: 'InvalidToken' }, { status: 401 }));

			await ok(rpc.get('com.atproto.server.getSession'));

			expect(onUpdate).toHaveBeenCalledOnce();
			expect(session.session.accessJwt).not.toBe(originalJwt);
		});

		it('does not refresh on non-ExpiredToken 400 responses', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate },
			);
			const rpc = new Client({ handler: session });

			onUpdate.mockClear();

			// regular 400 XRPC error
			pds.fetch.mockResolvedValueOnce(
				Response.json({ error: 'InvalidRequest', message: 'bad' }, { status: 400 }),
			);
			const res1 = await rpc.get('com.atproto.server.getSession');
			expect(res1.ok).toBe(false);

			// non-JSON 400
			pds.fetch.mockResolvedValueOnce(new Response('bad request', { status: 400 }));
			const res2 = await rpc.get('com.atproto.server.getSession');
			expect(res2.ok).toBe(false);

			// oversized content-length 400
			pds.fetch.mockResolvedValueOnce(
				Response.json(
					{ error: 'ExpiredToken', message: 'x'.repeat(200) },
					{ status: 400, headers: { 'content-length': '250' } },
				),
			);
			const res3 = await rpc.get('com.atproto.server.getSession');
			expect(res3.ok).toBe(false);

			expect(onUpdate).not.toHaveBeenCalled();
		});

		it('passes through requests that already have an authorization header', async () => {
			const pds = createMockPds();
			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);

			pds.fetch.mockClear();
			pds.fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));

			const response = await session.handle('/xrpc/com.atproto.server.getSession', {
				headers: { authorization: 'Bearer custom-token' },
			});

			expect(response.status).toBe(401);
			expect(pds.fetch).toHaveBeenCalledOnce();
			const [, init] = pds.fetch.mock.calls[0]!;
			expect(new Headers(init?.headers).get('authorization')).toBe('Bearer custom-token');
		});

		it('deduplicates concurrent token refreshes', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate },
			);
			const rpc = new Client({ handler: session });

			onUpdate.mockClear();
			const originalJwt = session.session.accessJwt;
			pds.expireAccessToken(originalJwt);

			let expiredCalls = 0;
			let refreshCalls = 0;

			await pds.fetch.withImplementation(
				(input, init) => {
					const request = new Request(input, init);
					if (request.headers.get('authorization') === `Bearer ${originalJwt}`) {
						expiredCalls++;
					}
					if (request.url.includes('/xrpc/com.atproto.server.refreshSession')) {
						refreshCalls++;
					}
					return pds.defaultFetch(request);
				},
				async () => {
					await Promise.all([
						ok(rpc.get('com.atproto.server.getSession')),
						ok(rpc.get('com.atproto.server.getSession')),
						ok(rpc.get('com.atproto.server.getSession')),
					]);
				},
			);

			expect(expiredCalls).toBe(3);
			expect(refreshCalls).toBe(1);
			expect(onUpdate).toHaveBeenCalledOnce();
			expect(session.session.accessJwt).not.toBe(originalJwt);
		});

		it('preserves session on transient refresh failure', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();
			const onUpdateFailure = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate, onUpdateFailure },
			);
			const rpc = new Client({ handler: session });

			onUpdate.mockClear();
			const originalJwt = session.session.accessJwt;
			pds.expireAccessToken(originalJwt);

			await pds.fetch.withImplementation(
				(input, init) => {
					const request = new Request(input, init);
					if (request.url.includes('/xrpc/com.atproto.server.refreshSession')) {
						return Promise.resolve(new Response(undefined, { status: 500 }));
					}
					return pds.defaultFetch(request);
				},
				async () => {
					const response = await rpc.get('com.atproto.server.getSession');
					if (response.ok) {
						expect.fail('getSession call should not succeed');
					}
					expect(response.data.error).toBe('ExpiredToken');
				},
			);

			expect(session.destroyed).toBe(false);
			expect(session.session.accessJwt).toBe(originalJwt);
			expect(onUpdate).not.toHaveBeenCalled();
			expect(onUpdateFailure).toHaveBeenCalledOnce();
		});

		it('recovers after a network rejection during refresh', async () => {
			const pds = createMockPds();
			const onUpdate = vi.fn();
			const onUpdateFailure = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onUpdate, onUpdateFailure },
			);
			const rpc = new Client({ handler: session });

			onUpdate.mockClear();
			const originalJwt = session.session.accessJwt;
			pds.expireAccessToken(originalJwt);

			await pds.fetch.withImplementation(
				(input, init) => {
					const request = new Request(input, init);
					if (request.url.includes('/xrpc/com.atproto.server.refreshSession')) {
						return Promise.reject(new TypeError('network error'));
					}
					return pds.defaultFetch(request);
				},
				async () => {
					const response = await rpc.get('com.atproto.server.getSession');
					expect(response.ok).toBe(false);
				},
			);

			expect(session.destroyed).toBe(false);
			expect(session.session.accessJwt).toBe(originalJwt);
			expect(onUpdateFailure).toHaveBeenCalledOnce();
			expect(onUpdate).not.toHaveBeenCalled();

			// session must not be poisoned — a subsequent call should refresh successfully
			await expect(ok(rpc.get('com.atproto.server.getSession'))).resolves.toBeDefined();
			expect(session.destroyed).toBe(false);
			expect(session.session.accessJwt).not.toBe(originalJwt);
			expect(onUpdate).toHaveBeenCalledOnce();
		});

		it('destroys session on permanent refresh rejection', async () => {
			const pds = createMockPds();
			const onDelete = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onDelete },
			);
			const rpc = new Client({ handler: session });

			pds.expireAccessToken(session.session.accessJwt);
			pds.revokeByRefreshToken(session.session.refreshJwt);

			const response = await rpc.get('com.atproto.server.getSession');
			expect(response.ok).toBe(false);
			expect(session.destroyed).toBe(true);
			expect(onDelete).toHaveBeenCalledOnce();
		});

		it('destroys session if refresh returns a different DID', async () => {
			const pds = createMockPds();
			const onDelete = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onDelete },
			);

			pds.state.did = 'did:plc:impostor';

			await expect(session.refresh()).rejects.toBeInstanceOf(ClientResponseError);
			expect(session.destroyed).toBe(true);
			expect(onDelete).toHaveBeenCalledOnce();
		});

		it('does not retry ReadableStream bodies after refresh', async () => {
			const pds = createMockPds();
			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);

			const originalJwt = session.session.accessJwt;
			pds.fetch.mockClear();
			pds.fetch.mockResolvedValueOnce(Response.json({ error: 'ExpiredToken' }, { status: 400 }));

			const stream = new ReadableStream({
				start(controller) {
					controller.close();
				},
			});

			const response = await session.handle('/xrpc/com.atproto.repo.uploadBlob', {
				method: 'POST',
				body: stream,
			});

			expect(response.status).toBe(400);
			// refresh happened, but the stream request was not retried
			expect(session.session.accessJwt).not.toBe(originalJwt);
			expect(pds.fetch).toHaveBeenCalledTimes(2);
		});
	});

	// #endregion

	// #region logout and disposal

	describe('logout and disposal', () => {
		it('logs out and destroys session', async () => {
			const pds = createMockPds();
			const onDelete = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onDelete },
			);

			expect(session.destroyed).toBe(false);

			await session.logout();

			expect(session.destroyed).toBe(true);
			expect(onDelete).toHaveBeenCalledOnce();
			expect(() => session.session).toThrow();
			expect(() => session.did).toThrow();
			expect(() => session.dispatchUrl).toThrow();
		});

		it('treats expected invalid-token errors during logout as destroyed', async () => {
			for (const response of [
				Response.json({ error: 'InvalidToken', message: 'Token could not be verified' }, { status: 400 }),
				Response.json({ error: 'ExpiredToken', message: 'Token has expired' }, { status: 400 }),
				Response.json({ error: 'AuthenticationFailed' }, { status: 401 }),
			]) {
				const pds = createMockPds();
				const onDelete = vi.fn();

				const session = await PasswordSession.login(
					{ service: pds.service, identifier: 'user1.test', password: 'password' },
					{ fetch: pds.fetch, onDelete },
				);

				pds.fetch.mockResolvedValueOnce(response);

				await session.logout();

				expect(session.destroyed).toBe(true);
				expect(onDelete).toHaveBeenCalledOnce();
			}
		});

		it('preserves session on logout HTTP failure', async () => {
			const pds = createMockPds();
			const onDelete = vi.fn();
			const onDeleteFailure = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onDelete, onDeleteFailure },
			);

			await pds.fetch.withImplementation(
				(input, init) => {
					const request = new Request(input, init);
					if (request.url.includes('/xrpc/com.atproto.server.deleteSession')) {
						return Promise.resolve(new Response(undefined, { status: 500 }));
					}
					return pds.defaultFetch(request);
				},
				async () => {
					await expect(session.logout()).rejects.toBeInstanceOf(ClientResponseError);
				},
			);

			expect(session.destroyed).toBe(false);
			expect(onDelete).not.toHaveBeenCalled();
			expect(onDeleteFailure).toHaveBeenCalledOnce();
		});

		it('recovers after a network rejection during logout', async () => {
			const pds = createMockPds();
			const onDelete = vi.fn();
			const onDeleteFailure = vi.fn();

			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch, onDelete, onDeleteFailure },
			);

			await pds.fetch.withImplementation(
				(input, init) => {
					const request = new Request(input, init);
					if (request.url.includes('/xrpc/com.atproto.server.deleteSession')) {
						return Promise.reject(new TypeError('network error'));
					}
					return pds.defaultFetch(request);
				},
				async () => {
					await expect(session.logout()).rejects.toThrow(TypeError);
				},
			);

			expect(session.destroyed).toBe(false);
			expect(onDelete).not.toHaveBeenCalled();
			expect(onDeleteFailure).toHaveBeenCalledOnce();

			// session must not be poisoned, a subsequent logout should succeed
			await session.logout();
			expect(session.destroyed).toBe(true);
			expect(onDelete).toHaveBeenCalledOnce();
		});

		it('deletes session server-side without resuming', async () => {
			const pds = createMockPds();
			const session = await PasswordSession.login(
				{ service: pds.service, identifier: 'user1.test', password: 'password' },
				{ fetch: pds.fetch },
			);
			const saved = session.session;

			const onDelete = vi.fn();
			await PasswordSession.delete(saved, { fetch: pds.fetch, onDelete });

			expect(onDelete).toHaveBeenCalledOnce();
			// refresh token should now be revoked on server
			await expect(
				PasswordSession.resume(
					{ ...saved, accessJwt: createJwt('at+jwt', { exp: 0 }) },
					{ fetch: pds.fetch },
				),
			).rejects.toBeInstanceOf(ClientResponseError);
		});

		it('logs out via Symbol.asyncDispose', async () => {
			const pds = createMockPds();
			const onDelete = vi.fn();

			let ref!: PasswordSession;
			{
				await using session = await PasswordSession.login(
					{ service: pds.service, identifier: 'user1.test', password: 'password' },
					{ fetch: pds.fetch, onDelete },
				);
				ref = session;
				expect(ref.destroyed).toBe(false);
			}

			expect(ref.destroyed).toBe(true);
			expect(onDelete).toHaveBeenCalledOnce();
		});
	});

	// #endregion
});
