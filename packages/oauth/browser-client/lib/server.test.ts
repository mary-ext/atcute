import { describe, expect, it, vi } from 'vitest';

import {
	CLIENT_ID,
	OTHER_DID,
	REDIRECT_URI,
	TEST_DID,
	TEST_ISSUER,
	TEST_PDS,
	asRequest,
	decodeJwtSegment,
	getRequestUrl,
	makeAsMetadata,
	makePrMetadata,
	makeTokenResponse,
	useTestEnv,
} from './_test-util/harness.ts';
import { configureOAuth } from './config.ts';
import { generateDpopKey } from './crypto.ts';
import { FetchResponseError, LoginError, OAuthResponseError, TokenRefreshError } from './errors.ts';
import { exchangeCode, pushAuthorizationRequest, refreshTokens, revokeToken } from './server.ts';
import type { ClientAssertionFetcher, PersistedAuthorizationServerMetadata, TokenInfo } from './types.ts';

const env = useTestEnv();

const SERVER: PersistedAuthorizationServerMetadata = {
	issuer: TEST_ISSUER,
	token_endpoint: `${TEST_ISSUER}/oauth/token`,
	revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
};

describe('server', () => {
	describe('pushAuthorizationRequest', () => {
		it('sends form-encoded body with client_id, skips undefined fields, and disables redirects', async () => {
			const dpopKey = await generateDpopKey();
			let capturedParams: URLSearchParams | undefined;

			env.mockFetch.mockImplementationOnce(async (input) => {
				const req = asRequest(input);
				expect(req.method).toBe('POST');
				expect(req.redirect).toBe('manual');
				expect(req.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
				capturedParams = new URLSearchParams(await req.text());
				return Response.json({ request_uri: 'urn:ietf:params:oauth:request_uri:123', expires_in: 60 });
			});

			const res = await pushAuthorizationRequest(makeAsMetadata(), dpopKey, {
				scope: 'atproto',
				prompt: undefined,
				state: 'sid-1',
			});

			expect(res.request_uri).toBe('urn:ietf:params:oauth:request_uri:123');
			expect(capturedParams?.get('client_id')).toBe(CLIENT_ID);
			expect(capturedParams?.get('scope')).toBe('atproto');
			expect(capturedParams?.get('state')).toBe('sid-1');
			expect(capturedParams?.has('prompt')).toBe(false);
		});
	});

	describe('exchangeCode', () => {
		it('exchanges code and reuses expected identity when sub matches', async () => {
			const dpopKey = await generateDpopKey();
			let bodyParams: URLSearchParams | undefined;

			env.mockFetch.mockImplementationOnce(async (input) => {
				bodyParams = new URLSearchParams(await asRequest(input).text());
				return makeTokenResponse({ access_token: 'tok-1', refresh_token: 'ref-1' });
			});

			const result = await exchangeCode(SERVER, dpopKey, 'code-1', 'verifier-1', {
				sub: TEST_DID,
				aud: TEST_PDS,
			});

			expect(bodyParams?.get('grant_type')).toBe('authorization_code');
			expect(bodyParams?.get('redirect_uri')).toBe(REDIRECT_URI);
			expect(bodyParams?.get('code')).toBe('code-1');
			expect(bodyParams?.get('code_verifier')).toBe('verifier-1');
			expect(bodyParams?.get('client_id')).toBe(CLIENT_ID);

			expect(result.info).toEqual({ sub: TEST_DID, aud: TEST_PDS, server: SERVER });
			expect(result.token).toMatchObject({
				access: 'tok-1',
				refresh: 'ref-1',
				type: 'DPoP',
				scope: 'atproto',
			});
			expect(result.token.expires_at).toBeTypeOf('number');
			expect(env.resolveIdentity).not.toHaveBeenCalled();
		});

		it.each([
			['nothing was expected of the account', undefined],
			['another account was expected', { sub: TEST_DID, aud: TEST_PDS }],
		])('resolves the identity and adopts its PDS when %s', async (_name, expected) => {
			const dpopKey = await generateDpopKey();
			const otherPds = 'https://other-pds.example.com';

			env.resolveIdentity.mockResolvedValueOnce({
				did: OTHER_DID,
				handle: 'bob.example.com',
				pds: otherPds,
			});

			env.mockFetch.mockImplementation(async (input) => {
				const url = getRequestUrl(input);
				if (url === SERVER.token_endpoint) {
					return makeTokenResponse({ access_token: 'tok-other', sub: OTHER_DID, expires_in: undefined });
				}
				if (url === `${otherPds}/.well-known/oauth-protected-resource`) {
					return Response.json(makePrMetadata({ resource: otherPds, authorization_servers: [TEST_ISSUER] }));
				}
				if (url === `${TEST_ISSUER}/.well-known/oauth-authorization-server`) {
					return Response.json(makeAsMetadata());
				}
				throw new Error(`unexpected fetch: ${url}`);
			});

			const result = await exchangeCode(SERVER, dpopKey, 'code-1', 'verifier-1', expected);

			expect(env.resolveIdentity).toHaveBeenCalledWith(OTHER_DID);
			expect(result.info.sub).toBe(OTHER_DID);
			expect(result.info.aud).toBe(otherPds);
			expect(result.token.expires_at).toBeUndefined();
		});

		describe.each([
			['the refresh token', { access_token: 'access', refresh_token: 'refresh' }, 'refresh'],
			['the access token if there is no refresh token', { access_token: 'access' }, 'access'],
		])('revokes %s', (_name, tokens, expected) => {
			/** exchanges a code for `tokens`, with the account using `issuer` */
			const exchange = async (issuer: string) => {
				const revokedTokens: (string | null)[] = [];

				env.mockFetch.mockImplementation(async (input) => {
					const url = getRequestUrl(input);
					switch (url) {
						case SERVER.token_endpoint: {
							return makeTokenResponse(tokens);
						}
						case `${TEST_PDS}/.well-known/oauth-protected-resource`: {
							return Response.json(makePrMetadata({ authorization_servers: [issuer] }));
						}
						case `${issuer}/.well-known/oauth-authorization-server`: {
							return Response.json(makeAsMetadata({ issuer }));
						}
						case SERVER.revocation_endpoint: {
							revokedTokens.push(new URLSearchParams(await asRequest(input).text()).get('token'));
							return new Response(null, { status: 200 });
						}
					}
					throw new Error(`unexpected fetch: ${url}`);
				});

				const err = await exchangeCode(SERVER, await generateDpopKey(), 'code-1', 'verifier-1').catch(
					(e: unknown) => e,
				);
				return { err, revokedTokens };
			};

			it('when the account uses another issuer', async () => {
				const { err, revokedTokens } = await exchange('https://other-auth.example.com');

				expect(err).toBeInstanceOf(LoginError);
				expect(revokedTokens).toEqual([expected]);
			});

			it('when the account cannot be resolved', async () => {
				const failure = new Error('plc outage');
				env.resolveIdentity.mockRejectedValueOnce(failure);
				const { err, revokedTokens } = await exchange(TEST_ISSUER);

				expect(err).toBe(failure);
				expect(revokedTokens).toEqual([expected]);
			});
		});

		it('does not send a revocation request when malformed token response has neither token', async () => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(
				Response.json({
					sub: TEST_DID,
					scope: 'atproto',
					token_type: 'DPoP',
				}),
			);

			await expect(exchangeCode(SERVER, dpopKey, 'code-1', 'verifier-1')).rejects.toThrow(FetchResponseError);
			expect(env.mockFetch).toHaveBeenCalledTimes(1);
		});
	});

	describe('refreshTokens', () => {
		const baseToken: TokenInfo = {
			scope: 'atproto',
			type: 'DPoP',
			access: 'old-access',
			refresh: 'old-refresh',
			expires_at: Date.now() - 1_000,
		};

		it('preserves previous refresh token when omitted and replaces it when rotated', async () => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(
				makeTokenResponse({ access_token: 'new-access-1', expires_in: 600 }),
			);

			const t1 = await refreshTokens(SERVER, dpopKey, TEST_DID, baseToken);
			expect(t1.access).toBe('new-access-1');
			expect(t1.refresh).toBe('old-refresh');

			env.mockFetch.mockResolvedValueOnce(
				makeTokenResponse({ access_token: 'new-access-2', refresh_token: 'new-refresh-2', expires_in: 600 }),
			);

			const t2 = await refreshTokens(SERVER, dpopKey, TEST_DID, t1);
			expect(t2.access).toBe('new-access-2');
			expect(t2.refresh).toBe('new-refresh-2');
		});

		it('throws TokenRefreshError without fetching if refresh token is missing', async () => {
			const dpopKey = await generateDpopKey();
			const noRefresh: TokenInfo = { scope: 'atproto', type: 'DPoP', access: 'tok' };

			await expect(refreshTokens(SERVER, dpopKey, TEST_DID, noRefresh)).rejects.toThrow(TokenRefreshError);
			expect(env.mockFetch).not.toHaveBeenCalled();
		});

		it('throws TokenRefreshError on sub mismatch without revoking', async () => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(
				makeTokenResponse({
					access_token: 'wrong-tok',
					refresh_token: 'wrong-ref',
					sub: OTHER_DID,
				}),
			);

			await expect(refreshTokens(SERVER, dpopKey, TEST_DID, baseToken)).rejects.toThrow(TokenRefreshError);
			expect(env.mockFetch).toHaveBeenCalledTimes(1);
		});
	});

	describe('revokeToken and confidential client assertions', () => {
		it('sends client assertion with POST DPoP proof and accepts empty 200 OK', async () => {
			const dpopKey = await generateDpopKey();
			const fetchClientAssertion = vi.fn<ClientAssertionFetcher>(async ({ aud, createDpopProof }) => {
				const proof = await createDpopProof('https://app.example.com/api/cab', 'cab-nonce');
				const payload = decodeJwtSegment(proof.split('.')[1]!);
				expect(payload).toMatchObject({
					htm: 'POST',
					htu: 'https://app.example.com/api/cab',
					nonce: 'cab-nonce',
				});
				expect(aud).toBe(TEST_ISSUER);
				return {
					client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
					client_assertion: 'signed-assertion-jwt',
				};
			});

			configureOAuth({
				metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
				identityResolver: env.identityResolver,
				fetchClientAssertion,
				storageName: env.storagePrefix,
			});

			let revokeParams: URLSearchParams | undefined;
			env.mockFetch.mockImplementationOnce(async (input) => {
				revokeParams = new URLSearchParams(await asRequest(input).text());
				return new Response(null, { status: 200 });
			});

			await revokeToken(SERVER, dpopKey, 'ref-to-revoke');

			expect(fetchClientAssertion).toHaveBeenCalledTimes(1);
			expect(revokeParams?.get('token')).toBe('ref-to-revoke');
			expect(revokeParams?.get('client_id')).toBe(CLIENT_ID);
			expect(revokeParams?.get('client_assertion')).toBe('signed-assertion-jwt');
			expect(revokeParams?.get('client_assertion_type')).toBe(
				'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
			);
		});

		it('no-ops without revocation_endpoint and swallows network/HTTP errors', async () => {
			const dpopKey = await generateDpopKey();
			const noRevoke: PersistedAuthorizationServerMetadata = {
				issuer: TEST_ISSUER,
				token_endpoint: `${TEST_ISSUER}/oauth/token`,
			};

			await revokeToken(noRevoke, dpopKey, 'tok');
			expect(env.mockFetch).not.toHaveBeenCalled();

			env.mockFetch.mockRejectedValueOnce(new TypeError('offline'));
			await expect(revokeToken(SERVER, dpopKey, 'tok')).resolves.toBeUndefined();
		});
	});

	describe('response error handling', () => {
		const token: TokenInfo = { scope: 'atproto', type: 'DPoP', access: 'a', refresh: 'r' };

		it('throws FetchResponseError on redirects and non-JSON responses', async () => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(
				new Response(null, { status: 307, headers: { location: 'https://evil.example.com/token' } }),
			);
			const redirectErr = await refreshTokens(SERVER, dpopKey, TEST_DID, token).catch((e) => e);
			expect(redirectErr).toBeInstanceOf(FetchResponseError);
			expect(redirectErr.status).toBe(307);

			env.mockFetch.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
			const htmlErr = await refreshTokens(SERVER, dpopKey, TEST_DID, token).catch((e) => e);
			expect(htmlErr).toBeInstanceOf(FetchResponseError);
			expect(htmlErr.status).toBe(502);
		});

		it('throws OAuthResponseError on non-2xx JSON responses', async () => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(
				Response.json({ error: 'invalid_client', error_description: 'bad assertion' }, { status: 401 }),
			);

			const err = await pushAuthorizationRequest(makeAsMetadata(), dpopKey, { scope: 'atproto' }).catch(
				(e) => e,
			);
			expect(err).toBeInstanceOf(OAuthResponseError);
			expect(err).toMatchObject({
				status: 401,
				error: 'invalid_client',
				description: 'bad assertion',
			});
		});

		it.each([
			['null JSON', null],
			['array JSON', []],
			['primitive JSON', 'ok'],
		])('throws FetchResponseError on 200 %s', async (_, body) => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(Response.json(body));
			const err = await pushAuthorizationRequest(makeAsMetadata(), dpopKey, { scope: 'atproto' }).catch(
				(e) => e,
			);
			expect(err).toBeInstanceOf(FetchResponseError);
			expect(err.status).toBe(200);
		});

		it.each([
			['missing sub', { access_token: 't', token_type: 'DPoP', scope: 'atproto' }],
			['missing scope', { access_token: 't', token_type: 'DPoP', sub: TEST_DID }],
			['missing access_token', { token_type: 'DPoP', scope: 'atproto', sub: TEST_DID }],
			['non-DPoP token_type', { access_token: 't', token_type: 'Bearer', scope: 'atproto', sub: TEST_DID }],
		])('throws FetchResponseError on malformed token response: %s', async (_, body) => {
			const dpopKey = await generateDpopKey();

			env.mockFetch.mockResolvedValueOnce(Response.json(body));
			await expect(
				exchangeCode(SERVER, dpopKey, 'code', 'verifier', { sub: TEST_DID, aud: TEST_PDS }),
			).rejects.toThrow(FetchResponseError);
		});
	});
});
