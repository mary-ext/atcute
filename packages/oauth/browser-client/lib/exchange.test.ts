import { describe, expect, it, vi } from 'vitest';

import {
	CLIENT_ID,
	OTHER_DID,
	REDIRECT_URI,
	TEST_DID,
	TEST_ISSUER,
	TEST_PDS,
	asRequest,
	getRequestUrl,
	makeAsMetadata,
	makePrMetadata,
	useTestEnv,
} from './_test-util/harness.ts';
import { configureOAuth } from './config.ts';
import { sha256Base64Url } from './crypto.ts';
import { AuthorizationError, LoginError, OAuthResponseError } from './errors.ts';
import { createAuthorizationUrl, finalizeAuthorization } from './exchange.ts';
import { getStoredSession } from './sessions.ts';
import { readState, writeState } from './store.ts';

const env = useTestEnv();

const findStoredStateKey = (): string | undefined => {
	return Array.from({ length: env.localStore.length }, (_, i) => env.localStore.key(i)!).find((k) =>
		k.startsWith(`${env.storagePrefix}:states:`),
	);
};

const setupStandardAuthFlow = (options?: {
	onPar?: (params: URLSearchParams) => Response | void;
	tokenSub?: string;
	revokedTokens?: string[];
}) => {
	env.mockFetch.mockImplementation(async (input) => {
		const url = getRequestUrl(input);

		if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
			return Response.json(makePrMetadata());
		}
		if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
			return Response.json(makeAsMetadata());
		}
		if (url === `${TEST_ISSUER}/oauth/par`) {
			const params = new URLSearchParams(await asRequest(input).text());
			const custom = options?.onPar?.(params);
			if (custom) {
				return custom;
			}
			return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:abc', expires_in: 60 });
		}
		if (url === `${TEST_ISSUER}/oauth/token`) {
			return Response.json({
				access_token: 'tok-1',
				refresh_token: 'ref-1',
				token_type: 'DPoP',
				scope: 'atproto',
				sub: options?.tokenSub ?? TEST_DID,
				expires_in: 3600,
			});
		}
		if (url === `${TEST_ISSUER}/oauth/revoke`) {
			const token = new URLSearchParams(await asRequest(input).text()).get('token');
			if (token !== null) {
				options?.revokedTokens?.push(token);
			}
			return new Response(null, { status: 200 });
		}

		throw new Error(`unexpected fetch: ${url}`);
	});
};

describe('exchange', () => {
	describe('createAuthorizationUrl', () => {
		it('sends PAR with PKCE S256, optional parameters, and stores minimal state for account target', async () => {
			let parParams: URLSearchParams | undefined;
			setupStandardAuthFlow({
				onPar(params) {
					parParams = params;
				},
			});

			const authUrl = await createAuthorizationUrl({
				target: { type: 'account', identifier: 'alice.example.com' },
				scope: 'atproto transition:generic',
				state: { next: '/home' },
				prompt: 'consent',
				display: 'popup',
				locale: 'en-US',
			});

			expect(authUrl.origin + authUrl.pathname).toBe(`${TEST_ISSUER}/oauth/authorize`);
			expect(authUrl.searchParams.get('client_id')).toBe(CLIENT_ID);
			expect(authUrl.searchParams.get('request_uri')).toBe('urn:ietf:params:oauth:request_uri:abc');

			const stateKey = findStoredStateKey()!;
			const sid = stateKey.slice(`${env.storagePrefix}:states:`.length);
			const savedState = readState(sid)!;

			expect(Object.keys(savedState.metadata).toSorted()).toEqual([
				'issuer',
				'revocation_endpoint',
				'token_endpoint',
			]);
			expect(savedState.sub).toBe(TEST_DID);
			expect(savedState.aud).toBe(TEST_PDS);
			expect(savedState.state).toEqual({ next: '/home' });

			expect(parParams?.get('client_id')).toBe(CLIENT_ID);
			expect(parParams?.get('redirect_uri')).toBe(REDIRECT_URI);
			expect(parParams?.get('response_type')).toBe('code');
			expect(parParams?.get('response_mode')).toBe('fragment');
			expect(parParams?.get('scope')).toBe('atproto transition:generic');
			expect(parParams?.get('state')).toBe(sid);
			expect(parParams?.get('login_hint')).toBe('alice.example.com');
			expect(parParams?.get('prompt')).toBe('consent');
			expect(parParams?.get('display')).toBe('popup');
			expect(parParams?.get('ui_locales')).toBe('en-US');
			expect(parParams?.get('code_challenge_method')).toBe('S256');
			expect(parParams?.get('code_challenge')).toBe(await sha256Base64Url(savedState.verifier));
		});

		it('falls back login_hint to DID when resolved handle is handle.invalid', async () => {
			let loginHint: string | null = null;
			env.resolveIdentity.mockResolvedValueOnce({
				did: TEST_DID,
				handle: 'handle.invalid',
				pds: TEST_PDS,
			});
			setupStandardAuthFlow({
				onPar(params) {
					loginHint = params.get('login_hint');
				},
			});

			await createAuthorizationUrl({
				target: { type: 'account', identifier: TEST_DID },
				scope: 'atproto',
			});

			expect(loginHint).toBe(TEST_DID);
		});

		it('omits login_hint and expected identity for pds targets', async () => {
			let parParams: URLSearchParams | undefined;
			setupStandardAuthFlow({
				onPar(params) {
					parParams = params;
				},
			});

			await createAuthorizationUrl({
				target: { type: 'pds', serviceUrl: TEST_PDS },
				scope: 'atproto',
			});

			expect(parParams?.has('login_hint')).toBe(false);
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);
			const savedState = readState(sid)!;
			expect(savedState.sub).toBeUndefined();
			expect(savedState.aud).toBeUndefined();
			expect(env.resolveIdentity).not.toHaveBeenCalled();
		});

		it('does not leave orphaned pending state in storage when PAR fails', async () => {
			setupStandardAuthFlow({
				onPar: () => Response.json({ error: 'invalid_scope' }, { status: 400 }),
			});

			await expect(
				createAuthorizationUrl({
					target: { type: 'pds', serviceUrl: TEST_PDS },
					scope: 'bad:scope',
				}),
			).rejects.toThrow(OAuthResponseError);

			expect(findStoredStateKey()).toBeUndefined();
		});
	});

	describe('finalizeAuthorization', () => {
		it('completes account-targeted flow without duplicate identity lookup and prevents replay', async () => {
			setupStandardAuthFlow();

			await createAuthorizationUrl({
				target: { type: 'account', identifier: 'alice.example.com' },
				scope: 'atproto',
				state: { next: '/home' },
			});
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);

			const { session, state } = await finalizeAuthorization(
				new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code-1' }),
			);

			expect(session.info.sub).toBe(TEST_DID);
			expect(session.info.aud).toBe(TEST_PDS);
			expect(session.token.access).toBe('tok-1');
			expect(state).toEqual({ next: '/home' });
			expect(getStoredSession(TEST_DID)?.token.access).toBe('tok-1');
			expect(env.resolveIdentity).toHaveBeenCalledTimes(1);

			// replaying the consumed state fails
			await expect(
				finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code-1' })),
			).rejects.toThrow(LoginError);
		});

		it.each([
			['false', false, false],
			['0', 0, 0],
			['empty string', '', ''],
			['undefined (defaults to null)', undefined, null],
		])('preserves caller state: %s', async (_, inputState, expectedState) => {
			setupStandardAuthFlow();

			await createAuthorizationUrl({
				target: { type: 'account', identifier: 'alice.example.com' },
				scope: 'atproto',
				state: inputState,
			});
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);

			const { state } = await finalizeAuthorization(
				new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code' }),
			);
			expect(state).toBe(expectedState);
		});

		it('resolves identity on pds-targeted login and revokes orphaned grant if resolution fails', async () => {
			const revokedTokens: string[] = [];
			setupStandardAuthFlow({ revokedTokens });

			await createAuthorizationUrl({
				target: { type: 'pds', serviceUrl: TEST_PDS },
				scope: 'atproto',
			});
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);
			const savedState = readState(sid)!;

			// transient resolution failure after code exchange must revoke the orphaned grant
			env.resolveIdentity.mockRejectedValueOnce(new Error('plc outage'));
			await expect(
				finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'code-1' })),
			).rejects.toThrow('plc outage');
			expect(revokedTokens).toEqual(['ref-1']);

			// when resolution succeeds, stores the resolved session
			writeState('pds-ok', savedState);
			const { session } = await finalizeAuthorization(
				new URLSearchParams({ iss: TEST_ISSUER, state: 'pds-ok', code: 'code-2' }),
			);
			expect(session.info.sub).toBe(TEST_DID);
			expect(session.info.aud).toBe(TEST_PDS);
		});

		it('re-resolves identity and revokes orphaned grant on issuer mismatch when a different account logs in', async () => {
			const otherPds = 'https://other-pds.example.com';
			const otherIssuer = 'https://other-auth.example.com';
			const revokedTokens: string[] = [];

			env.resolveIdentity.mockImplementation(async (ident) => {
				if (ident === OTHER_DID) {
					return { did: OTHER_DID, handle: 'bob.example.com', pds: otherPds };
				}
				return { did: TEST_DID, handle: 'alice.example.com', pds: TEST_PDS };
			});

			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === `${TEST_PDS}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata());
				}
				if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata());
				}
				if (url === `${otherPds}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata({ resource: otherPds, authorization_servers: [otherIssuer] }));
				}
				if (url === `${otherIssuer}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata({ issuer: otherIssuer }));
				}
				if (url === `${TEST_ISSUER}/oauth/par`) {
					return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:m', expires_in: 60 });
				}
				if (url === `${TEST_ISSUER}/oauth/token`) {
					return Response.json({
						access_token: 'tok-bad',
						refresh_token: 'ref-bad',
						token_type: 'DPoP',
						scope: 'atproto',
						sub: OTHER_DID,
					});
				}
				if (url === `${TEST_ISSUER}/oauth/revoke`) {
					const token = new URLSearchParams(await asRequest(input).text()).get('token');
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
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);

			await expect(
				finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code' })),
			).rejects.toThrow(LoginError);

			expect(env.resolveIdentity).toHaveBeenCalledTimes(2);
			expect(revokedTokens).toEqual(['ref-bad']);
		});

		it('validates callback parameters, issuer, and OAuth errors while consuming state', async () => {
			setupStandardAuthFlow();

			await createAuthorizationUrl({
				target: { type: 'account', identifier: 'alice.example.com' },
				scope: 'atproto',
			});
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);
			const savedState = readState(sid)!;

			// missing parameters
			await expect(finalizeAuthorization(new URLSearchParams({ code: 'abc' }))).rejects.toThrow(LoginError);
			await expect(finalizeAuthorization(new URLSearchParams({ state: sid }))).rejects.toThrow(LoginError);

			// unknown state
			await expect(
				finalizeAuthorization(new URLSearchParams({ iss: TEST_ISSUER, state: 'unknown', code: 'abc' })),
			).rejects.toThrow(LoginError);

			// OAuth error callback throws AuthorizationError and consumes state
			const authErr = await finalizeAuthorization(
				new URLSearchParams({
					iss: TEST_ISSUER,
					state: sid,
					error: 'access_denied',
					error_description: 'user cancelled',
				}),
			).catch((e) => e);
			expect(authErr).toBeInstanceOf(AuthorizationError);
			expect(authErr).toMatchObject({ error: 'access_denied', description: 'user cancelled' });
			expect(readState(sid)).toBeUndefined();

			// missing iss
			writeState('no-iss', savedState);
			await expect(
				finalizeAuthorization(new URLSearchParams({ state: 'no-iss', code: 'abc' })),
			).rejects.toThrow('missing issuer parameter');

			// mismatched iss
			writeState('bad-iss', savedState);
			await expect(
				finalizeAuthorization(
					new URLSearchParams({ iss: 'https://evil.example.com', state: 'bad-iss', code: 'abc' }),
				),
			).rejects.toThrow('issuer mismatch');
		});

		it('still returns the session and reports persist failure via onPersistError on quota exceeded', async () => {
			const onPersistError = vi.fn();
			configureOAuth({
				metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
				identityResolver: env.identityResolver,
				storageName: env.storagePrefix,
				onPersistError,
			});
			setupStandardAuthFlow();

			await createAuthorizationUrl({
				target: { type: 'account', identifier: 'alice.example.com' },
				scope: 'atproto',
			});
			const sid = findStoredStateKey()!.slice(`${env.storagePrefix}:states:`.length);

			env.localStore.failWrites = true;
			const { session } = await finalizeAuthorization(
				new URLSearchParams({ iss: TEST_ISSUER, state: sid, code: 'auth-code' }),
			);

			expect(session.token.access).toBe('tok-1');
			expect(onPersistError).toHaveBeenCalledTimes(1);
			expect(onPersistError.mock.calls[0]?.[0]).toBe(TEST_DID);
			expect(getStoredSession(TEST_DID)?.token.access).toBe('tok-1');
		});
	});
});
