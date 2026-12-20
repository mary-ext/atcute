import type { Did } from '@atcute/lexicons';
import { type DpopNonceCache, type DpopPrivateJwk, createDpopProofSigner } from '@atcute/oauth-crypto';
import type { Keyset } from '@atcute/oauth-keyset';
import {
	type AtprotoAuthorizationServerMetadata,
	type AtprotoOAuthTokenResponse,
	type OAuthClientMetadata,
	type OAuthParResponse,
	atprotoOAuthTokenResponseSchema,
	oauthParResponseSchema,
} from '@atcute/oauth-types';
import { parseResponseAsJson, pipe, readResponseAsText, validateJsonWith } from '@atcute/util-fetch';

import {
	ERROR_RESPONSE_MAX_SIZE,
	JSON_MIME,
	PAR_RESPONSE_MAX_SIZE,
	TOKEN_RESPONSE_MAX_SIZE,
} from './constants.ts';
import { OAuthResponseError, TokenRefreshError } from './errors.ts';
import {
	type ClientAuthMethod,
	type ClientCredentialsFactory,
	createClientAssertionFactory,
} from './oauth-client-auth.ts';
import type { OAuthResolver } from './resolvers/index.ts';
import type { TokenSet } from './types/token-set.ts';

const processTokenResponse = pipe(
	parseResponseAsJson(JSON_MIME, TOKEN_RESPONSE_MAX_SIZE),
	validateJsonWith(atprotoOAuthTokenResponseSchema),
);

const processParResponse = pipe(
	parseResponseAsJson(JSON_MIME, PAR_RESPONSE_MAX_SIZE),
	validateJsonWith(oauthParResponseSchema),
);

const readErrorResponse = readResponseAsText(ERROR_RESPONSE_MAX_SIZE);

export interface OAuthServerAgentOptions {
	/** negotiated client authentication method */
	authMethod: ClientAuthMethod;
	/** DPoP private key */
	dpopKey: DpopPrivateJwk;
	/** authorization server metadata */
	serverMetadata: AtprotoAuthorizationServerMetadata;
	/** client metadata */
	clientMetadata: OAuthClientMetadata;
	/** override client_id (used to preserve a loopback session's original client_id across scope changes) */
	clientId?: string;
	/** DPoP nonce cache, keyed by origin */
	dpopNonces: DpopNonceCache;
	/** OAuth resolver for identity verification */
	oauthResolver: OAuthResolver;
	/** client's private keyset, or undefined for public clients */
	keyset: Keyset | undefined;
	/** custom fetch implementation */
	fetch?: typeof globalThis.fetch;
}

export interface ServerRequestOptions {
	/** abort signal */
	signal?: AbortSignal;
}

/**
 * handles OAuth operations with an authorization server.
 *
 * manages token exchange, refresh, and revocation with DPoP support.
 */
export class OAuthServerAgent {
	readonly authMethod: ClientAuthMethod;
	readonly dpopKey: DpopPrivateJwk;
	readonly serverMetadata: AtprotoAuthorizationServerMetadata;
	readonly clientMetadata: OAuthClientMetadata;
	readonly oauthResolver: OAuthResolver;
	readonly keyset: Keyset | undefined;
	readonly dpopNonces: DpopNonceCache;

	private readonly clientId: string;
	private readonly signDpop: ReturnType<typeof createDpopProofSigner>;
	private readonly fetch: typeof globalThis.fetch;
	private readonly clientCredentialsFactory: ClientCredentialsFactory;

	constructor(options: OAuthServerAgentOptions) {
		this.authMethod = options.authMethod;
		this.dpopKey = options.dpopKey;
		this.serverMetadata = options.serverMetadata;
		this.clientMetadata = options.clientMetadata;
		this.clientId = options.clientId ?? options.clientMetadata.client_id!;
		this.oauthResolver = options.oauthResolver;
		this.keyset = options.keyset;
		this.dpopNonces = options.dpopNonces;
		this.fetch = options.fetch ?? globalThis.fetch;

		const supportedAlgs = options.serverMetadata.dpop_signing_alg_values_supported;
		if (supportedAlgs?.length && !supportedAlgs.includes(options.dpopKey.alg)) {
			throw new Error(
				`DPoP key algorithm ${options.dpopKey.alg} not supported by server: ${supportedAlgs.join(', ')}`,
			);
		}

		this.clientCredentialsFactory = createClientAssertionFactory({
			authMethod: options.authMethod,
			serverMetadata: options.serverMetadata,
			clientId: this.clientId,
			keyset: options.keyset,
		});

		this.signDpop = createDpopProofSigner(options.dpopKey);
	}

	get issuer(): string {
		return this.serverMetadata.issuer;
	}

	/**
	 * revokes a token (access or refresh).
	 *
	 * @param token token to revoke
	 * @param options request options
	 */
	async revoke(token: string, options?: ServerRequestOptions): Promise<void> {
		const endpoint = this.serverMetadata.revocation_endpoint;
		if (!endpoint) {
			return;
		}

		try {
			const response = await this.request(endpoint, { token }, options?.signal);
			await response.body?.cancel();
		} catch {
			// ignore revocation errors
		}
	}

	/**
	 * exchanges an authorization code for tokens.
	 *
	 * @param code authorization code from callback
	 * @param codeVerifier PKCE code verifier
	 * @param redirectUri redirect URI used in authorization request
	 * @param options request options
	 * @returns token set with verified subject
	 */
	async exchangeCode(
		code: string,
		codeVerifier: string,
		redirectUri: string,
		options?: ServerRequestOptions,
	): Promise<TokenSet> {
		const now = Date.now();

		const tokenResponse = await this.requestToken(
			{
				grant_type: 'authorization_code',
				redirect_uri: redirectUri,
				code,
				code_verifier: codeVerifier,
			},
			options?.signal,
		);

		try {
			// IMPORTANT: verify that the subject's issuer matches this server
			const aud = await this.verifyIssuer(tokenResponse.sub, options?.signal);

			return {
				iss: this.issuer,
				sub: tokenResponse.sub,
				aud,
				scope: tokenResponse.scope,
				access_token: tokenResponse.access_token,
				refresh_token: tokenResponse.refresh_token,
				token_type: tokenResponse.token_type,
				issued_at: now,
				expires_at:
					typeof tokenResponse.expires_in === 'number' ? now + tokenResponse.expires_in * 1000 : undefined,
			};
		} catch (err) {
			// revoke on verification failure
			await this.revoke(tokenResponse.refresh_token ?? tokenResponse.access_token);
			throw err;
		}
	}

	/**
	 * refreshes an existing token set.
	 *
	 * @param tokenSet current token set
	 * @param options request options
	 * @returns new token set
	 * @throws {TokenRefreshError} if no refresh token or refresh fails
	 */
	async refresh(tokenSet: TokenSet, options?: ServerRequestOptions): Promise<TokenSet> {
		if (!tokenSet.refresh_token) {
			throw new TokenRefreshError(tokenSet.sub, 'no refresh token available');
		}

		// verify issuer BEFORE refresh to avoid unnecessary requests
		const aud = await this.verifyIssuer(tokenSet.sub, options?.signal);

		// stop checking signal after this point — refresh tokens are single-use
		options?.signal?.throwIfAborted();

		const now = Date.now();

		const tokenResponse = await this.requestToken({
			grant_type: 'refresh_token',
			refresh_token: tokenSet.refresh_token,
		});

		if (tokenResponse.sub !== tokenSet.sub) {
			await this.revoke(tokenResponse.refresh_token ?? tokenResponse.access_token);
			throw new TokenRefreshError(tokenSet.sub, `token set sub mismatch after refresh`);
		}

		return {
			iss: this.issuer,
			sub: tokenSet.sub,
			aud,
			scope: tokenResponse.scope,
			access_token: tokenResponse.access_token,
			// RFC 6749 §6: retain previous refresh token if the AS does not issue a new one
			refresh_token: tokenResponse.refresh_token ?? tokenSet.refresh_token,
			token_type: tokenResponse.token_type,
			issued_at: now,
			expires_at:
				typeof tokenResponse.expires_in === 'number' ? now + tokenResponse.expires_in * 1000 : undefined,
		};
	}

	/**
	 * sends a pushed authorization request (PAR).
	 *
	 * @param params authorization request parameters
	 * @param options request options
	 * @returns PAR response with request_uri
	 */
	async pushAuthorizationRequest(
		params: Record<string, string>,
		options?: ServerRequestOptions,
	): Promise<OAuthParResponse> {
		const endpoint = this.serverMetadata.pushed_authorization_request_endpoint;
		const { json } = await processParResponse(await this.request(endpoint, params, options?.signal));
		return json;
	}

	/**
	 * verifies that the subject's authorization server matches this one.
	 *
	 * this is a critical security check per atproto OAuth spec.
	 *
	 * @param sub user's DID
	 * @param signal abort signal
	 * @returns user's PDS URL
	 * @throws if issuer doesn't match
	 */
	private async verifyIssuer(sub: Did, signal?: AbortSignal): Promise<string> {
		const timeout = AbortSignal.timeout(10_000);
		const combined = signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout;

		const resolved = await this.oauthResolver.resolveFromIdentity(sub, {
			noCache: true,
			signal: combined,
		});

		if (this.issuer !== resolved.metadata.issuer) {
			throw new TypeError(
				`issuer mismatch: token issued by ${this.issuer}, but identity resolves to ${resolved.metadata.issuer}`,
			);
		}

		return resolved.identity.pds;
	}

	/** makes a token endpoint request. */
	private async requestToken(
		params: Record<string, string | undefined>,
		signal?: AbortSignal,
	): Promise<AtprotoOAuthTokenResponse> {
		const endpoint = this.serverMetadata.token_endpoint;
		const { json } = await processTokenResponse(await this.request(endpoint, params, signal));
		return json;
	}

	/** builds a form-encoded body with fresh client credentials for each attempt. */
	private async buildRequestBody(params: Record<string, string | undefined>): Promise<string> {
		const credentials = await this.clientCredentialsFactory();

		const body = new URLSearchParams();
		for (const [key, value] of Object.entries(params)) {
			if (value !== undefined) {
				body.set(key, value);
			}
		}

		// always add client_id
		body.set('client_id', this.clientId);

		// add client credentials for confidential clients
		if (credentials) {
			body.set('client_assertion_type', credentials.client_assertion_type);
			body.set('client_assertion', credentials.client_assertion);
		}

		return body.toString();
	}

	/** sends an authenticated request; throws on non-2xx responses. */
	private async request(
		endpoint: string,
		params: Record<string, string | undefined>,
		signal?: AbortSignal,
	): Promise<Response> {
		const { origin } = new URL(endpoint);
		const htu = buildHtu(endpoint);

		let nonce: string | undefined;
		try {
			nonce = await this.dpopNonces.get(origin);
		} catch {
			// ignore cache errors
		}

		const send = async (dpopNonce: string | undefined): Promise<Response> => {
			// mint fresh client_assertion (jti) and DPoP proof per attempt so use_dpop_nonce retries don't replay jti
			const [body, proof] = await Promise.all([
				this.buildRequestBody(params),
				this.signDpop('POST', htu, dpopNonce),
			]);

			const request = new Request(endpoint, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					DPoP: proof,
				},
				body,
				signal,
				// the DPoP proof is bound to this endpoint, so a redirect target could never accept it
				redirect: 'manual',
			});

			return (0, this.fetch)(request);
		};

		let response = await send(nonce);

		const nextNonce = response.headers.get('DPoP-Nonce');
		if (nextNonce && nextNonce !== nonce) {
			try {
				await this.dpopNonces.set(origin, nextNonce);
			} catch {
				// ignore cache errors
			}
		}

		if (response.ok) {
			return response;
		}

		let parsedError = await parseOAuthError(response);

		// retry once on use_dpop_nonce when the server provided a fresh nonce
		if (
			response.status === 400 &&
			parsedError.error === 'use_dpop_nonce' &&
			nextNonce &&
			nextNonce !== nonce
		) {
			await response.body?.cancel();

			response = await send(nextNonce);

			const retryNonce = response.headers.get('DPoP-Nonce');
			if (retryNonce && retryNonce !== nextNonce) {
				try {
					await this.dpopNonces.set(origin, retryNonce);
				} catch {
					// ignore cache errors
				}
			}

			if (response.ok) {
				return response;
			}

			parsedError = await parseOAuthError(response);
		}

		throw new OAuthResponseError(response, parsedError.error, parsedError.errorDescription);
	}
}

const buildHtu = (url: string): string => {
	const fragmentIdx = url.indexOf('#');
	const queryIdx = url.indexOf('?');
	const end = fragmentIdx === -1 ? queryIdx : queryIdx === -1 ? fragmentIdx : Math.min(fragmentIdx, queryIdx);

	return end === -1 ? url : url.slice(0, end);
};

const parseOAuthError = async (response: Response): Promise<{ error: string; errorDescription?: string }> => {
	let error = 'unknown_error';
	let errorDescription: string | undefined;

	try {
		// cloned so that the body stays readable from `OAuthResponseError.response`
		const { text } = await readErrorResponse(response.clone());
		const json = JSON.parse(text);
		if (typeof json === 'object' && json !== null) {
			if (typeof json.error === 'string') {
				error = json.error;
			}
			if (typeof json.error_description === 'string') {
				errorDescription = json.error_description;
			} else if (typeof json.message === 'string') {
				errorDescription = json.message;
			}
		}
	} catch {
		// ignore parse errors
	}

	return { error, errorDescription };
};
