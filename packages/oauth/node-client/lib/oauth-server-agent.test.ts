import { type DpopNonceCache, generateClientAssertionKey, generateDpopKey } from '@atcute/oauth-crypto';
import { Keyset } from '@atcute/oauth-keyset';
import {
	type AtprotoAuthorizationServerMetadata,
	buildClientMetadata,
	buildPublicClientMetadata,
} from '@atcute/oauth-types';

import { describe, expect, it, vi } from 'vitest';

import {
	CLIENT_ID,
	ISSUER,
	OTHER_DID,
	PDS_URL,
	REDIRECT_URI,
	TEST_DID,
	createAsMetadata,
	createTokenResponse,
	decodeJwt,
} from './_test-util/harness.ts';
import { AuthMethodUnsatisfiableError, OAuthResponseError, TokenRefreshError } from './errors.ts';
import type { ClientAuthMethod } from './oauth-client-auth.ts';
import { OAuthServerAgent } from './oauth-server-agent.ts';
import type { OAuthResolver } from './resolvers/index.ts';
import type { TokenSet } from './types/token-set.ts';
import { MemoryStore } from './utils/memory-store.ts';

interface AgentOptions {
	/** responses to give, in order */
	responses?: (Response | Error)[];
	/** issuer that the account's identity resolves to */
	accountIssuer?: string;
	isPublic?: boolean;
	authMethod?: ClientAuthMethod;
	serverMetadata?: AtprotoAuthorizationServerMetadata;
	dpopNonces?: DpopNonceCache;
}

const createAgent = async (options: AgentOptions = {}) => {
	const {
		responses = [],
		accountIssuer = ISSUER,
		isPublic = false,
		authMethod = isPublic ? { method: 'none' } : { method: 'private_key_jwt', kid: 'main' },
		serverMetadata = createAsMetadata(),
		dpopNonces = new MemoryStore(),
	} = options;

	const requests: { request: Request; params: URLSearchParams }[] = [];
	const pending = [...responses];

	const fetch: typeof globalThis.fetch = async (input) => {
		const request = new Request(input);
		requests.push({ request, params: new URLSearchParams(await request.clone().text()) });

		const response = pending.shift();
		if (response === undefined) {
			throw new Error(`unexpected fetch to ${request.url}`);
		}
		if (response instanceof Error) {
			throw response;
		}
		return response;
	};

	const keyset = isPublic ? undefined : new Keyset([await generateClientAssertionKey('main')]);
	const clientMetadata =
		keyset !== undefined
			? buildClientMetadata({ client_id: CLIENT_ID, redirect_uris: [REDIRECT_URI], scope: 'atproto' }, keyset)
			: buildPublicClientMetadata({ redirect_uris: ['http://127.0.0.1/callback'], scope: 'atproto' });

	const agent = new OAuthServerAgent({
		authMethod,
		dpopKey: await generateDpopKey(),
		serverMetadata,
		clientMetadata,
		dpopNonces,
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial mock
		oauthResolver: {
			resolveFromIdentity: async () => ({ metadata: { issuer: accountIssuer }, identity: { pds: PDS_URL } }),
		} as unknown as OAuthResolver,
		keyset,
		fetch,
	});

	return { agent, requests, clientId: clientMetadata.client_id };
};

const TOKEN_SET: TokenSet = {
	iss: ISSUER,
	sub: TEST_DID,
	aud: PDS_URL,
	scope: 'atproto',
	access_token: 'old-access',
	refresh_token: 'old-refresh',
	token_type: 'DPoP',
};

const PAR_RESPONSE = { request_uri: 'urn:ietf:params:oauth:request_uri:abc123', expires_in: 60 };

const nonceChallenge = (nonce: string): Response => {
	return Response.json({ error: 'use_dpop_nonce' }, { status: 400, headers: { 'DPoP-Nonce': nonce } });
};

describe('client credentials', () => {
	const OPERATIONS: [name: string, body: unknown, run: (agent: OAuthServerAgent) => Promise<unknown>][] = [
		['PAR', PAR_RESPONSE, (agent) => agent.pushAuthorizationRequest({ response_type: 'code' })],
		['code exchange', createTokenResponse(), (agent) => agent.exchangeCode('code', 'verifier', REDIRECT_URI)],
		['refresh', createTokenResponse(), (agent) => agent.refresh(TOKEN_SET)],
		['revocation', {}, (agent) => agent.revoke('token')],
	];

	it.each(OPERATIONS)('are signed for a confidential client on %s', async (_name, body, run) => {
		const { agent, requests, clientId } = await createAgent({ responses: [Response.json(body)] });

		await run(agent);

		const { params } = requests[0]!;
		expect(params.get('client_id')).toBe(clientId);
		expect(params.get('client_assertion_type')).toBe(
			'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
		);

		const { header, payload } = decodeJwt(params.get('client_assertion')!);
		expect(header.kid).toBe('main');
		expect(payload).toMatchObject({ iss: clientId, sub: clientId, aud: ISSUER });
	});

	it.each(OPERATIONS)('are absent for a public client on %s', async (_name, body, run) => {
		const { agent, requests, clientId } = await createAgent({
			isPublic: true,
			responses: [Response.json(body)],
		});

		await run(agent);

		const { params } = requests[0]!;
		expect(params.get('client_id')).toBe(clientId);
		expect([...params.keys()]).not.toContain('client_assertion');
	});

	it.each<[name: string, options: AgentOptions]>([
		['the key is gone', { authMethod: { method: 'private_key_jwt', kid: 'missing' } }],
		[
			'the server dropped private_key_jwt',
			{ serverMetadata: createAsMetadata({ token_endpoint_auth_methods_supported: ['none'] }) },
		],
		[
			'the server dropped the key algorithm',
			{ serverMetadata: createAsMetadata({ token_endpoint_auth_signing_alg_values_supported: ['ES384'] }) },
		],
		[
			'the server dropped public clients',
			{
				isPublic: true,
				serverMetadata: createAsMetadata({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }),
			},
		],
		[
			'the client lost its keyset',
			{ isPublic: true, authMethod: { method: 'private_key_jwt', kid: 'main' } },
		],
	])('cannot be produced once %s', async (_name, options) => {
		await expect(createAgent(options)).rejects.toThrow(AuthMethodUnsatisfiableError);
	});
});

describe('exchangeCode()', () => {
	it('returns a token set for the PDS of the verified account', async () => {
		const { agent, requests } = await createAgent({ responses: [Response.json(createTokenResponse())] });
		const before = Date.now();

		const tokenSet = await agent.exchangeCode('auth-code', 'verifier', REDIRECT_URI);

		expect(Object.fromEntries(requests[0]!.params)).toMatchObject({
			grant_type: 'authorization_code',
			code: 'auth-code',
			code_verifier: 'verifier',
			redirect_uri: REDIRECT_URI,
		});
		expect(tokenSet).toMatchObject({
			iss: ISSUER,
			sub: TEST_DID,
			aud: PDS_URL,
			access_token: 'access-1',
			refresh_token: 'refresh-1',
		});
		expect(tokenSet.expires_at! - tokenSet.issued_at!).toBe(3_600_000);
		expect(tokenSet.issued_at).toBeGreaterThanOrEqual(before);
	});
});

describe('refresh()', () => {
	it.each([
		['adopts the new refresh token', 'new-refresh', 'new-refresh'],
		['keeps the old refresh token if none was issued', undefined, 'old-refresh'],
	])('%s', async (_name, issued, expected) => {
		const { agent, requests } = await createAgent({
			responses: [Response.json(createTokenResponse({ access_token: 'new-access', refresh_token: issued }))],
		});

		const tokenSet = await agent.refresh(TOKEN_SET);

		expect(requests[0]!.params.get('refresh_token')).toBe('old-refresh');
		expect(tokenSet).toMatchObject({ access_token: 'new-access', refresh_token: expected });
	});

	it.each([
		[
			'there is no refresh token',
			{},
			{ ...TOKEN_SET, refresh_token: undefined },
			'no refresh token available',
		],
		[
			'the account moved to another issuer',
			{ accountIssuer: 'https://other.example.com' },
			TOKEN_SET,
			'issuer mismatch',
		],
	])('does not spend the token when %s', async (_name, options, tokenSet, message) => {
		const { agent, requests } = await createAgent(options);

		await expect(agent.refresh(tokenSet)).rejects.toThrow(message);
		expect(requests).toEqual([]);
	});

	it('revokes the new grant when it is for another account', async () => {
		const { agent, requests } = await createAgent({
			responses: [Response.json(createTokenResponse({ sub: OTHER_DID })), new Response(null)],
		});

		await expect(agent.refresh(TOKEN_SET)).rejects.toThrow(TokenRefreshError);
		expect(requests).toHaveLength(2);
		expect(requests[1]!.request.url).toBe(`${ISSUER}/oauth/revoke`);
		expect(requests[1]!.params.get('token')).toBe('refresh-1');
	});
});

describe('revoke()', () => {
	it.each([
		['network failures', new TypeError('network down')],
		['error responses', Response.json({ error: 'server_error' }, { status: 500 })],
	])('ignores %s', async (_name, response) => {
		const { agent, requests } = await createAgent({ responses: [response] });

		await expect(agent.revoke('token')).resolves.toBeUndefined();
		expect(requests).toHaveLength(1);
	});

	it('does nothing if the server has no endpoint for it', async () => {
		const { agent, requests } = await createAgent({
			serverMetadata: createAsMetadata({ revocation_endpoint: undefined }),
		});

		await agent.revoke('token');
		expect(requests).toEqual([]);
	});
});

describe('error responses', () => {
	it.each([
		['its error', { error: 'invalid_request' }, { error: 'invalid_request', errorDescription: undefined }],
		[
			'its description',
			{ error: 'invalid_request', error_description: 'bad redirect_uri' },
			{ error: 'invalid_request', errorDescription: 'bad redirect_uri' },
		],
		[
			'an XRPC message in place of a description',
			{ error: 'InvalidRequest', message: 'pds error message' },
			{ error: 'InvalidRequest', errorDescription: 'pds error message' },
		],
		[
			'an unknown error if it is not an object',
			'nope',
			{ error: 'unknown_error', errorDescription: undefined },
		],
	])('are thrown with %s, leaving the body readable', async (_name, body, expected) => {
		const { agent } = await createAgent({ responses: [Response.json(body, { status: 400 })] });

		const err = await agent.pushAuthorizationRequest({}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(OAuthResponseError);
		expect(err).toMatchObject({ status: 400, ...expected });
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked above
		expect(await (err as OAuthResponseError).response.json()).toEqual(body);
	});

	it('include redirects, which are not followed', async () => {
		const { agent, requests } = await createAgent({
			responses: [
				new Response(null, { status: 307, headers: { location: 'https://other.example.com/par' } }),
			],
		});

		await expect(agent.pushAuthorizationRequest({})).rejects.toMatchObject({
			name: 'OAuthResponseError',
			status: 307,
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.request.redirect).toBe('manual');
	});

	it('are not read past a limit', async () => {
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
		const { agent } = await createAgent({ responses: [new Response(body, { status: 400 })] });

		await expect(agent.pushAuthorizationRequest({})).rejects.toMatchObject({ error: 'unknown_error' });
		expect(pulls).toBeLessThan(20);
	});
});

describe('DPoP nonces', () => {
	it('are adopted by retrying with a fresh proof and client assertion', async () => {
		const dpopNonces = new MemoryStore<string, string>();
		const { agent, requests } = await createAgent({
			dpopNonces,
			responses: [
				nonceChallenge('nonce-1'),
				Response.json(PAR_RESPONSE, { headers: { 'DPoP-Nonce': 'nonce-2' } }),
				Response.json(PAR_RESPONSE),
			],
		});

		await expect(agent.pushAuthorizationRequest({})).resolves.toMatchObject(PAR_RESPONSE);
		expect(dpopNonces.get(ISSUER)).toBe('nonce-2');
		await agent.pushAuthorizationRequest({});

		const proofs = requests.map(({ request }) => decodeJwt(request.headers.get('dpop')!).payload);
		expect(proofs.map((proof) => proof.nonce)).toEqual([undefined, 'nonce-1', 'nonce-2']);
		expect(proofs[0]).toMatchObject({ htm: 'POST', htu: `${ISSUER}/oauth/par` });

		const assertions = requests.map(({ params }) => decodeJwt(params.get('client_assertion')!).payload);
		expect(new Set([...proofs, ...assertions].map(({ jti }) => jti)).size).toBe(6);
	});

	it('are only retried once', async () => {
		const { agent, requests } = await createAgent({
			responses: [nonceChallenge('nonce-1'), nonceChallenge('nonce-2')],
		});

		await expect(agent.pushAuthorizationRequest({})).rejects.toMatchObject({ error: 'use_dpop_nonce' });
		expect(requests).toHaveLength(2);
	});

	it('are optional when their cache is down', async () => {
		const down = vi.fn<() => Promise<never>>(() => Promise.reject(new Error('cache down')));
		const { agent } = await createAgent({
			dpopNonces: { get: down, set: down },
			responses: [nonceChallenge('nonce-1'), Response.json(PAR_RESPONSE)],
		});

		await expect(agent.pushAuthorizationRequest({})).resolves.toMatchObject(PAR_RESPONSE);
		expect(down).toHaveBeenCalledTimes(2);
	});
});

it('refuses a DPoP key the server does not support', async () => {
	await expect(
		createAgent({ serverMetadata: createAsMetadata({ dpop_signing_alg_values_supported: ['RS256'] }) }),
	).rejects.toThrow('DPoP key algorithm ES256 not supported by server');
});
