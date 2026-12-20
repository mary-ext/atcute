import { generateClientAssertionKey, generateDpopKey } from '@atcute/oauth-crypto';
import { Keyset } from '@atcute/oauth-keyset';
import type { AtprotoAuthorizationServerMetadata } from '@atcute/oauth-types';

import { assert, describe, expect, it, vi } from 'vitest';

import { AuthMethodUnsatisfiableError, OAuthResponseError, TokenRefreshError } from './errors.ts';
import { OAuthServerAgent, type OAuthServerAgentOptions } from './oauth-server-agent.ts';
import type { OAuthResolver } from './resolvers/index.ts';
import { MemoryStore } from './utils/memory-store.ts';

const createMockMetadata = (): AtprotoAuthorizationServerMetadata => ({
	issuer: 'https://auth.example.com',
	authorization_endpoint: 'https://auth.example.com/oauth/authorize',
	token_endpoint: 'https://auth.example.com/oauth/token',
	pushed_authorization_request_endpoint: 'https://auth.example.com/oauth/par',
	revocation_endpoint: 'https://auth.example.com/oauth/revoke',
	dpop_signing_alg_values_supported: ['ES256'],
	scopes_supported: ['atproto'],
	response_types_supported: ['code'],
	grant_types_supported: ['authorization_code', 'refresh_token'],
	code_challenge_methods_supported: ['S256'],
	token_endpoint_auth_methods_supported: ['private_key_jwt'],
	token_endpoint_auth_signing_alg_values_supported: ['ES256'],
	authorization_response_iss_parameter_supported: true,
	require_pushed_authorization_requests: true,
	client_id_metadata_document_supported: true,
});

const createMockResponse = (status: number, body?: unknown, headers?: Record<string, string>): Response => {
	return new Response(body ? JSON.stringify(body) : null, {
		status,
		headers: {
			'Content-Type': 'application/json',
			...headers,
		},
	});
};

const createMockOAuthResolver = (overrides?: { issuer?: string; pds?: string }): OAuthResolver =>
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial mock
	({
		resolveFromIdentity: vi.fn().mockResolvedValue({
			metadata: { issuer: overrides?.issuer ?? 'https://auth.example.com' },
			identity: { pds: overrides?.pds ?? 'https://pds.example.com' },
		}),
	}) as unknown as OAuthResolver;

const createServerAgent = async (
	options?: Partial<OAuthServerAgentOptions> & { mockFetch?: typeof fetch },
): Promise<OAuthServerAgent> => {
	const privateKey = await generateClientAssertionKey('dpop-key', 'ES256');
	const dpopKey = await generateDpopKey();
	const keyset = new Keyset([privateKey]);

	return new OAuthServerAgent({
		authMethod: { method: 'private_key_jwt', kid: 'dpop-key' },
		dpopKey,
		serverMetadata: options?.serverMetadata ?? createMockMetadata(),
		clientMetadata: {
			client_id: 'https://app.example.com/client-metadata.json',
			client_name: 'Test App',
			redirect_uris: ['https://app.example.com/callback'],
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
			scope: 'atproto',
			application_type: 'web',
			dpop_bound_access_tokens: true,
			token_endpoint_auth_method: 'private_key_jwt',
			token_endpoint_auth_signing_alg: 'ES256',
		},
		dpopNonces: new MemoryStore({}),
		oauthResolver: options?.oauthResolver ?? createMockOAuthResolver(),
		keyset,
		fetch: options?.mockFetch,
	});
};

const createPublicServerAgent = async (
	options?: Partial<OAuthServerAgentOptions> & { mockFetch?: typeof fetch },
): Promise<OAuthServerAgent> => {
	const dpopKey = await generateDpopKey();

	return new OAuthServerAgent({
		authMethod: { method: 'none' },
		dpopKey,
		serverMetadata: options?.serverMetadata ?? {
			...createMockMetadata(),
			token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
		},
		clientMetadata: {
			client_id: 'http://localhost?redirect_uri=http://127.0.0.1/callback&scope=atproto',
			client_name: 'Test CLI',
			redirect_uris: ['http://127.0.0.1/callback'],
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
			scope: 'atproto',
			application_type: 'native',
			dpop_bound_access_tokens: true,
			token_endpoint_auth_method: 'none',
		},
		dpopNonces: new MemoryStore({}),
		oauthResolver: options?.oauthResolver ?? createMockOAuthResolver(),
		keyset: undefined,
		fetch: options?.mockFetch,
	});
};

describe('OAuthServerAgent', () => {
	// valid DID format for testing (did:plc uses base32 encoding)
	const TEST_DID = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';

	describe('exchangeCode', () => {
		it('should exchange code for tokens', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(200, {
					access_token: 'access-123',
					refresh_token: 'refresh-123',
					token_type: 'DPoP',
					expires_in: 3600,
					scope: 'atproto',
					sub: TEST_DID,
				}),
			);

			const agent = await createServerAgent({ mockFetch });

			const result = await agent.exchangeCode('auth-code', 'verifier', 'https://app.example.com/callback');

			expect(result.access_token).toBe('access-123');
			expect(result.refresh_token).toBe('refresh-123');
			expect(result.sub).toBe(TEST_DID);
			expect(result.iss).toBe('https://auth.example.com');
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it('should verify issuer matches identity resolution', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(200, {
					access_token: 'access-123',
					refresh_token: 'refresh-123',
					token_type: 'DPoP',
					scope: 'atproto',
					sub: TEST_DID,
				}),
			);

			const oauthResolver = createMockOAuthResolver({
				issuer: 'https://different-auth.example.com',
			});

			const agent = await createServerAgent({ mockFetch, oauthResolver });

			await expect(
				agent.exchangeCode('auth-code', 'verifier', 'https://app.example.com/callback'),
			).rejects.toThrow('issuer mismatch');

			// should have attempted to revoke
			expect(mockFetch).toHaveBeenCalledTimes(2);
		});

		it('should throw on error response', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(400, {
					error: 'invalid_grant',
					error_description: 'code expired',
				}),
			);

			const agent = await createServerAgent({ mockFetch });

			await expect(
				agent.exchangeCode('expired-code', 'verifier', 'https://app.example.com/callback'),
			).rejects.toThrow(OAuthResponseError);
		});
	});

	describe('refresh', () => {
		it('should refresh token set', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(200, {
					access_token: 'new-access-123',
					refresh_token: 'new-refresh-123',
					token_type: 'DPoP',
					expires_in: 3600,
					scope: 'atproto',
					sub: TEST_DID,
				}),
			);

			const agent = await createServerAgent({ mockFetch });

			const result = await agent.refresh({
				iss: 'https://auth.example.com',
				sub: TEST_DID,
				aud: 'https://pds.example.com',
				scope: 'atproto',
				access_token: 'old-access',
				refresh_token: 'old-refresh',
				token_type: 'DPoP',
			});

			expect(result.access_token).toBe('new-access-123');
			expect(result.refresh_token).toBe('new-refresh-123');
		});

		it('should retain previous refresh_token if AS omits refresh_token in response', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(200, {
					access_token: 'new-access-123',
					token_type: 'DPoP',
					expires_in: 3600,
					scope: 'atproto',
					sub: TEST_DID,
				}),
			);

			const agent = await createServerAgent({ mockFetch });

			const result = await agent.refresh({
				iss: 'https://auth.example.com',
				sub: TEST_DID,
				aud: 'https://pds.example.com',
				scope: 'atproto',
				access_token: 'old-access',
				refresh_token: 'kept-refresh',
				token_type: 'DPoP',
			});

			expect(result.access_token).toBe('new-access-123');
			expect(result.refresh_token).toBe('kept-refresh');
		});

		it('should throw TokenRefreshError if no refresh token', async () => {
			const agent = await createServerAgent({ mockFetch: vi.fn() });

			await expect(
				agent.refresh({
					iss: 'https://auth.example.com',
					sub: TEST_DID,
					aud: 'https://pds.example.com',
					scope: 'atproto',
					access_token: 'access',
					token_type: 'DPoP',
					// no refresh_token
				}),
			).rejects.toThrow(TokenRefreshError);
		});

		it('should verify issuer before refreshing', async () => {
			const oauthResolver = createMockOAuthResolver({
				issuer: 'https://different-auth.example.com',
			});

			const mockFetch = vi.fn();
			const agent = await createServerAgent({ mockFetch, oauthResolver });

			await expect(
				agent.refresh({
					iss: 'https://auth.example.com',
					sub: TEST_DID,
					aud: 'https://pds.example.com',
					scope: 'atproto',
					access_token: 'access',
					refresh_token: 'refresh',
					token_type: 'DPoP',
				}),
			).rejects.toThrow('issuer mismatch');

			// should NOT have made token request since issuer check failed first
			expect(mockFetch).not.toHaveBeenCalled();
		});

		it('should revoke token and throw TokenRefreshError if refreshed sub mismatches', async () => {
			const OTHER_DID = 'did:plc:z72i7hdynmk6r22z27h6tvur';
			const mockFetch = vi
				.fn()
				.mockResolvedValueOnce(
					createMockResponse(200, {
						access_token: 'new-access-123',
						refresh_token: 'new-refresh-123',
						token_type: 'DPoP',
						expires_in: 3600,
						scope: 'atproto',
						sub: OTHER_DID,
					}),
				)
				.mockResolvedValueOnce(createMockResponse(200));

			const agent = await createServerAgent({ mockFetch });

			await expect(
				agent.refresh({
					iss: 'https://auth.example.com',
					sub: TEST_DID,
					aud: 'https://pds.example.com',
					scope: 'atproto',
					access_token: 'old-access',
					refresh_token: 'old-refresh',
					token_type: 'DPoP',
				}),
			).rejects.toThrow(TokenRefreshError);

			expect(mockFetch).toHaveBeenCalledTimes(2);
			const revokeRequest = mockFetch.mock.calls[1]![0];
			expect(revokeRequest instanceof Request ? revokeRequest.url : String(revokeRequest)).toBe(
				'https://auth.example.com/oauth/revoke',
			);
			if (revokeRequest instanceof Request) {
				const body = new URLSearchParams(await revokeRequest.clone().text());
				expect(body.get('token')).toBe('new-refresh-123');
			}
		});
	});

	describe('pushAuthorizationRequest', () => {
		it('should send PAR and return request_uri', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(200, {
					request_uri: 'urn:ietf:params:oauth:request_uri:abc123',
					expires_in: 60,
				}),
			);

			const agent = await createServerAgent({ mockFetch });

			const result = await agent.pushAuthorizationRequest({
				response_type: 'code',
				redirect_uri: 'https://app.example.com/callback',
				scope: 'atproto',
				code_challenge: 'challenge',
				code_challenge_method: 'S256',
				state: 'state123',
			});

			expect(result.request_uri).toBe('urn:ietf:params:oauth:request_uri:abc123');
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it('should throw on PAR error', async () => {
			const mockFetch = vi.fn().mockResolvedValue(
				createMockResponse(400, {
					error: 'invalid_request',
					error_description: 'bad redirect_uri',
				}),
			);

			const agent = await createServerAgent({ mockFetch });

			await expect(
				agent.pushAuthorizationRequest({
					response_type: 'code',
					redirect_uri: 'https://malicious.example.com/callback',
					scope: 'atproto',
				}),
			).rejects.toThrow(OAuthResponseError);
		});
	});

	describe('revoke', () => {
		it('should revoke token', async () => {
			const mockFetch = vi.fn().mockResolvedValue(createMockResponse(200));

			const agent = await createServerAgent({ mockFetch });

			// should not throw
			await agent.revoke('token-to-revoke');

			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it('should silently ignore revocation errors', async () => {
			const mockFetch = vi.fn().mockRejectedValue(new Error('network error'));

			const agent = await createServerAgent({ mockFetch });

			// should not throw
			await agent.revoke('token-to-revoke');
		});

		it('should skip revocation if no endpoint', async () => {
			const mockFetch = vi.fn();
			const metadata = createMockMetadata();
			delete (metadata as Record<string, unknown>).revocation_endpoint;

			const agent = await createServerAgent({
				mockFetch,
				serverMetadata: metadata,
			});

			await agent.revoke('token');

			expect(mockFetch).not.toHaveBeenCalled();
		});
	});

	describe('issuer property', () => {
		it('should return server issuer', async () => {
			const agent = await createServerAgent({});

			expect(agent.issuer).toBe('https://auth.example.com');
		});
	});

	describe('public client support', () => {
		it('should exchange code without client_assertion for public clients', async () => {
			const mockFetch = vi.fn().mockImplementation(async (request: Request) => {
				// dpopFetch passes a Request object - read the body from it
				const body = await request.clone().text();
				expect(body).not.toContain('client_assertion');
				expect(body).toContain('client_id=http');

				return createMockResponse(200, {
					access_token: 'access-123',
					refresh_token: 'refresh-123',
					token_type: 'DPoP',
					expires_in: 3600,
					scope: 'atproto',
					sub: TEST_DID,
				});
			});

			const agent = await createPublicServerAgent({ mockFetch });

			const result = await agent.exchangeCode('auth-code', 'verifier', 'http://127.0.0.1/callback');

			expect(result.access_token).toBe('access-123');
			expect(result.sub).toBe(TEST_DID);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it('should refresh tokens without client_assertion for public clients', async () => {
			const mockFetch = vi.fn().mockImplementation(async (request: Request) => {
				const body = await request.clone().text();
				expect(body).not.toContain('client_assertion');
				expect(body).toContain('client_id=http');

				return createMockResponse(200, {
					access_token: 'new-access-123',
					refresh_token: 'new-refresh-123',
					token_type: 'DPoP',
					expires_in: 3600,
					scope: 'atproto',
					sub: TEST_DID,
				});
			});

			const agent = await createPublicServerAgent({ mockFetch });

			const result = await agent.refresh({
				iss: 'https://auth.example.com',
				sub: TEST_DID,
				aud: 'https://pds.example.com',
				scope: 'atproto',
				access_token: 'old-access',
				refresh_token: 'old-refresh',
				token_type: 'DPoP',
			});

			expect(result.access_token).toBe('new-access-123');
		});

		it('should send PAR without client_assertion for public clients', async () => {
			const mockFetch = vi.fn().mockImplementation(async (request: Request) => {
				const body = await request.clone().text();
				expect(body).not.toContain('client_assertion');
				expect(body).toContain('client_id=http');

				return createMockResponse(200, {
					request_uri: 'urn:ietf:params:oauth:request_uri:abc123',
					expires_in: 60,
				});
			});

			const agent = await createPublicServerAgent({ mockFetch });

			const result = await agent.pushAuthorizationRequest({
				response_type: 'code',
				redirect_uri: 'http://127.0.0.1/callback',
				scope: 'atproto',
				code_challenge: 'challenge',
				code_challenge_method: 'S256',
				state: 'state123',
			});

			expect(result.request_uri).toBe('urn:ietf:params:oauth:request_uri:abc123');
		});
	});

	describe('error responses', () => {
		it('should not follow redirects', async () => {
			const mockFetch = vi.fn(async (input: string | URL | Request): Promise<Response> => {
				assert(input instanceof Request);
				expect(input.redirect).toBe('manual');

				return new Response(null, { status: 307, headers: { location: 'https://other.example.com/par' } });
			});
			const agent = await createServerAgent({ mockFetch });

			await expect(agent.pushAuthorizationRequest({})).rejects.toMatchObject({
				name: 'OAuthResponseError',
				status: 307,
			});
			expect(mockFetch).toHaveBeenCalledTimes(1);
		});

		it('should keep the body readable from the thrown error', async () => {
			const mockFetch = vi.fn().mockResolvedValue(createMockResponse(400, { error: 'invalid_request' }));
			const agent = await createServerAgent({ mockFetch });

			const error = await agent.pushAuthorizationRequest({}).catch((err: unknown) => err);

			assert(error instanceof OAuthResponseError);
			expect(error.error).toBe('invalid_request');
			expect(await error.response.json()).toEqual({ error: 'invalid_request' });
		});

		it('should stop reading oversized bodies', async () => {
			let pulls = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (++pulls > 100) {
						controller.close();
						return;
					}
					controller.enqueue(new Uint8Array(1024).fill(0x20));
				},
			});

			const mockFetch = vi.fn().mockResolvedValue(new Response(body, { status: 400 }));
			const agent = await createServerAgent({ mockFetch });

			const error = await agent.pushAuthorizationRequest({}).catch((err: unknown) => err);

			assert(error instanceof OAuthResponseError);
			expect(error.error).toBe('unknown_error');
			expect(pulls).toBeLessThan(20);
		});

		it('should fall back to message field when error_description is absent', async () => {
			const mockFetch = vi
				.fn()
				.mockResolvedValue(
					createMockResponse(400, { error: 'InvalidRequest', message: 'pds error message' }),
				);
			const agent = await createServerAgent({ mockFetch });

			const error = await agent.pushAuthorizationRequest({}).catch((err: unknown) => err);

			assert(error instanceof OAuthResponseError);
			expect(error.error).toBe('InvalidRequest');
			expect(error.errorDescription).toBe('pds error message');
		});

		it('should mint a fresh client_assertion jti when retrying use_dpop_nonce', async () => {
			const jtis: string[] = [];

			const mockFetch = vi.fn(async (input: string | URL | Request) => {
				assert(input instanceof Request);
				const body = new URLSearchParams(await input.clone().text());
				const assertion = body.get('client_assertion');
				assert(assertion !== null);
				const payloadPart = assertion.split('.')[1]!.replaceAll('-', '+').replaceAll('_', '/');
				const payload: unknown = JSON.parse(atob(payloadPart));
				assert(
					typeof payload === 'object' &&
						payload !== null &&
						'jti' in payload &&
						typeof payload.jti === 'string',
				);
				jtis.push(payload.jti);

				if (jtis.length === 1) {
					return createMockResponse(400, { error: 'use_dpop_nonce' }, { 'DPoP-Nonce': 'nonce-1' });
				}

				return createMockResponse(200, {
					request_uri: 'urn:ietf:params:oauth:request_uri:abc123',
					expires_in: 60,
				});
			});

			const agent = await createServerAgent({ mockFetch });
			const result = await agent.pushAuthorizationRequest({ response_type: 'code' });

			expect(result.request_uri).toBe('urn:ietf:params:oauth:request_uri:abc123');
			expect(mockFetch).toHaveBeenCalledTimes(2);
			expect(jtis).toHaveLength(2);
			expect(jtis[0]).not.toBe(jtis[1]);
		});

		it('should throw AuthMethodUnsatisfiableError when key is missing or auth method dropped', async () => {
			const key = await generateClientAssertionKey('other-key', 'ES256');
			const dpopKey = await generateDpopKey();

			expect(
				() =>
					new OAuthServerAgent({
						authMethod: { method: 'private_key_jwt', kid: 'missing-key' },
						dpopKey,
						serverMetadata: createMockMetadata(),
						clientMetadata: {
							client_id: 'https://app.example.com/client-metadata.json',
							redirect_uris: ['https://app.example.com/callback'],
							grant_types: ['authorization_code', 'refresh_token'],
							response_types: ['code'],
							scope: 'atproto',
							application_type: 'web',
							dpop_bound_access_tokens: true,
							token_endpoint_auth_method: 'private_key_jwt',
							token_endpoint_auth_signing_alg: 'ES256',
						},
						dpopNonces: new MemoryStore({}),
						oauthResolver: createMockOAuthResolver(),
						keyset: new Keyset([key]),
					}),
			).toThrow(AuthMethodUnsatisfiableError);
		});
	});
});
