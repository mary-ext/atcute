import type { Did } from '@atcute/lexicons';
import { toBase64Url } from '@atcute/multibase';
import { encodeUtf8 } from '@atcute/uint8array';

interface MockSessionRecord {
	accessJwt: string;
	refreshJwt: string;
	expired: boolean;
}

interface MockPdsOptions {
	service?: string;
	password?: string;
	pdsEndpoint?: string;
	accessTtlSeconds?: number;
}

const encodeJwtPart = (data: unknown): string => toBase64Url(encodeUtf8(JSON.stringify(data)));

export const createJwt = (typ: 'at+jwt' | 'refresh+jwt', payload: Record<string, unknown>): string => {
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

/** in-memory PDS implementing the session endpoints */
export const createMockPds = (options: MockPdsOptions = {}) => {
	const service = options.service ?? 'https://pds.example';
	const did: Did = 'did:plc:user1';
	const state = {
		did,
		handle: 'user1.test',
		password: options.password ?? 'password',
		email: 'user@test.com',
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

	const handler = async (request: Request): Promise<Response> => {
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

	const requests: Request[] = [];
	const overrides = new Map<string, () => Response | Promise<Response>>();

	return {
		service,
		state,
		/** requests received so far */
		requests,
		/** methods called so far, without their `com.atproto.server.` prefix */
		calls: () => requests.map((request) => request.url.split('.').at(-1)!),
		/** answers calls to a method with something else, until given `undefined` */
		override(method: string, respond: (() => Response | Promise<Response>) | undefined) {
			if (respond !== undefined) {
				overrides.set(method, respond);
			} else {
				overrides.delete(method);
			}
		},
		fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const request = new Request(input, init);
			requests.push(request.clone());

			const respond = overrides.get(request.url.split('.').at(-1)!);
			return respond !== undefined ? await respond() : await handler(request);
		},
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
