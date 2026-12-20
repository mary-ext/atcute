import type { Did } from '@atcute/lexicons';

import { clientId, fetchClientAssertion, redirectUri } from './config.ts';
import { createDpopProofSigner } from './crypto.ts';
import { dpopFetch } from './dpop.ts';
import { FetchResponseError, LoginError, OAuthResponseError, TokenRefreshError } from './errors.ts';
import { extractContentType } from './http.ts';
import { resolveFromIdentifier } from './resolvers.ts';
import type {
	AuthorizationServerMetadata,
	DpopPrivateJwk,
	ExchangeInfo,
	ParResponse,
	PersistedAuthorizationServerMetadata,
	TokenInfo,
	TokenResponse,
} from './types.ts';

export const pickServerMetadata = (
	metadata: AuthorizationServerMetadata | PersistedAuthorizationServerMetadata,
): PersistedAuthorizationServerMetadata => {
	return {
		issuer: metadata.issuer,
		token_endpoint: metadata.token_endpoint,
		revocation_endpoint: metadata.revocation_endpoint,
	};
};

interface AuthServerRequestOptions {
	url: string;
	issuer: string;
	dpopKey: DpopPrivateJwk;
	payload: Record<string, string | undefined>;
}

const sendAuthServerRequest = async (options: AuthServerRequestOptions): Promise<Response> => {
	const { url, issuer, dpopKey } = options;
	let payload = options.payload;

	const sign = createDpopProofSigner(dpopKey);

	if (fetchClientAssertion !== undefined) {
		const assertion = await fetchClientAssertion({
			aud: issuer,
			createDpopProof: (htu, nonce) => sign('POST', htu, nonce),
		});

		payload = { ...payload, ...assertion };
	}

	// RFC 9126 §2.1 and RFC 6749 §3.2, authorization server endpoints take form-encoded bodies
	const body = new URLSearchParams();
	for (const [key, value] of Object.entries(payload)) {
		if (value !== undefined) {
			body.set(key, value);
		}
	}

	body.set('client_id', clientId);

	return dpopFetch(sign, 'auth-server', url, {
		method: 'post',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: body.toString(),
		// the DPoP proof is bound to this endpoint, so a redirect target could never accept it
		redirect: 'manual',
	});
};

const postAuthServerJson = async (
	options: AuthServerRequestOptions,
): Promise<{
	response: Response;
	// oxlint-disable-next-line typescript/no-explicit-any
	json: any;
}> => {
	const response = await sendAuthServerRequest(options);

	if (extractContentType(response.headers) !== 'application/json') {
		throw new FetchResponseError(response, `unexpected content-type`);
	}

	const json = await response.json();

	if (response.ok) {
		if (json === null || typeof json !== 'object' || Array.isArray(json)) {
			throw new FetchResponseError(response, `invalid json response`);
		}

		return { response, json };
	}

	throw new OAuthResponseError(response, json);
};

const processTokenResponse = (response: Response, res: TokenResponse, previous?: TokenInfo): TokenInfo => {
	if (!res.sub) {
		throw new FetchResponseError(response, `missing sub field in token response`);
	}
	if (!res.scope) {
		throw new FetchResponseError(response, `missing scope field in token response`);
	}
	if (!res.access_token) {
		throw new FetchResponseError(response, `missing access_token field in token response`);
	}
	if (res.token_type !== 'DPoP') {
		throw new FetchResponseError(response, `token response returned a non-dpop token`);
	}

	return {
		scope: res.scope,
		// RFC 6749 §6, the refresh token is only replaced when a new one is issued
		refresh: res.refresh_token ?? previous?.refresh,
		access: res.access_token,
		type: res.token_type,
		expires_at: typeof res.expires_in === 'number' ? Date.now() + res.expires_in * 1_000 : undefined,
	};
};

export const pushAuthorizationRequest = async (
	metadata: AuthorizationServerMetadata,
	dpopKey: DpopPrivateJwk,
	payload: Record<string, string | undefined>,
): Promise<ParResponse> => {
	const { json } = await postAuthServerJson({
		url: metadata.pushed_authorization_request_endpoint,
		issuer: metadata.issuer,
		dpopKey: dpopKey,
		payload: payload,
	});

	return json;
};

export const revokeToken = async (
	server: PersistedAuthorizationServerMetadata,
	dpopKey: DpopPrivateJwk,
	token: string,
): Promise<void> => {
	const url = server.revocation_endpoint;
	if (!url) {
		return;
	}

	try {
		const response = await sendAuthServerRequest({
			url: url,
			issuer: server.issuer,
			dpopKey: dpopKey,
			payload: { token },
		});
		await response.body?.cancel();
	} catch {
		// ignore revocation errors
	}
};

export const exchangeCode = async (
	server: PersistedAuthorizationServerMetadata,
	dpopKey: DpopPrivateJwk,
	code: string,
	verifier: string,
	expected?: { sub: Did; aud: string },
): Promise<{ info: ExchangeInfo; token: TokenInfo }> => {
	const { response, json } = await postAuthServerJson({
		url: server.token_endpoint,
		issuer: server.issuer,
		dpopKey: dpopKey,
		payload: {
			grant_type: 'authorization_code',
			redirect_uri: redirectUri,
			code: code,
			code_verifier: verifier,
		},
	});

	try {
		const token = processTokenResponse(response, json);
		const sub = json.sub;

		// for account-targeted logins, reuse the identity verified at PAR time when the same account came back
		if (expected !== undefined && sub === expected.sub) {
			return {
				token: token,
				info: {
					sub: sub,
					aud: expected.aud,
					server: server,
				},
			};
		}

		const resolved = await resolveFromIdentifier(sub);
		if (resolved.metadata.issuer !== server.issuer) {
			throw new LoginError(`issuer mismatch; got ${resolved.metadata.issuer}`);
		}

		return {
			token: token,
			info: {
				sub: sub,
				aud: resolved.identity.pds,
				server: pickServerMetadata(resolved.metadata),
			},
		};
	} catch (err) {
		// the state is already consumed and the tokens won't be returned, so clean up the orphaned grant
		const tokenToRevoke = json.refresh_token ?? json.access_token;
		if (tokenToRevoke) {
			await revokeToken(server, dpopKey, tokenToRevoke);
		}
		throw err;
	}
};

export const refreshTokens = async (
	server: PersistedAuthorizationServerMetadata,
	dpopKey: DpopPrivateJwk,
	sub: Did,
	token: TokenInfo,
): Promise<TokenInfo> => {
	if (!token.refresh) {
		throw new TokenRefreshError(sub, `no refresh token available`);
	}

	const { response, json } = await postAuthServerJson({
		url: server.token_endpoint,
		issuer: server.issuer,
		dpopKey: dpopKey,
		payload: {
			grant_type: 'refresh_token',
			refresh_token: token.refresh,
		},
	});

	if (sub !== json.sub) {
		throw new TokenRefreshError(sub, `sub mismatch in token response; got ${json.sub}`);
	}

	// not revoked on failure, the refresh token we sent is already spent and the grant may still be recoverable
	return processTokenResponse(response, json, token);
};
