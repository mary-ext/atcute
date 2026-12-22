import type { FetchHandlerObject } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { type DpopPrivateJwk, createDpopFetch } from '@atcute/oauth-crypto';
import type { AtprotoAuthorizationServerMetadata, AtprotoOAuthScope } from '@atcute/oauth-types';

import { TokenInvalidError, TokenRevokedError, isSessionInvalidError } from './errors.ts';
import type { OAuthServerAgent } from './oauth-server-agent.ts';
import type { SessionGetter } from './session-getter.ts';
import type { StoredSession } from './types/sessions.ts';

/** options for {@link OAuthSession.getTokenInfo}. */
export interface GetTokenInfoOptions {
	/** 'auto' (default): refresh if token is stale, true: force refresh even if not stale, false: don't refresh */
	refresh?: boolean | 'auto';
	/** abort signal */
	signal?: AbortSignal;
}

/** token information for external use. */
export interface TokenInfo {
	/** token expiration time */
	expiresAt?: Date;
	/** whether the token is expired */
	expired?: boolean;
	/** granted scope */
	scope: AtprotoOAuthScope;
	/** authorization server issuer */
	iss: string;
	/** resource server (PDS) URL */
	aud: string;
	/** user's DID */
	sub: Did;
}

/**
 * represents an authenticated user session.
 *
 * provides methods for making authenticated requests to the user's PDS and managing the session lifecycle.
 */
export class OAuthSession implements FetchHandlerObject {
	private readonly fetch: typeof globalThis.fetch;
	private dpopKeyD: string;
	private dpopFetch: typeof globalThis.fetch;

	/** server agent for this session's AS */
	readonly server: OAuthServerAgent;
	/** user's DID */
	readonly sub: Did;
	/** session ID in the session store (defaults to user's DID) */
	readonly sessionId: string;
	/** session getter for token management */
	private readonly sessionGetter: SessionGetter;

	constructor(
		server: OAuthServerAgent,
		sub: Did,
		sessionId: string,
		sessionGetter: SessionGetter,
		fetch: typeof globalThis.fetch = globalThis.fetch,
	) {
		this.server = server;
		this.sub = sub;
		this.sessionId = sessionId;
		this.sessionGetter = sessionGetter;
		this.fetch = fetch;
		this.dpopKeyD = server.dpopKey.d;
		this.dpopFetch = this.createDpopFetch(server.dpopKey);
	}

	/** user's DID. */
	get did(): Did {
		return this.sub;
	}

	/** authorization server metadata for this session. */
	get serverMetadata(): AtprotoAuthorizationServerMetadata {
		return this.server.serverMetadata;
	}

	private createDpopFetch(key: DpopPrivateJwk): typeof globalThis.fetch {
		return createDpopFetch({
			key,
			nonces: this.server.dpopNonces,
			supportedAlgs: this.server.serverMetadata.dpop_signing_alg_values_supported,
			isAuthServer: false,
			fetch: this.fetch,
		});
	}

	private adoptDpopKey(dpopKey: DpopPrivateJwk): void {
		// a re-login under the same sessionId mints a new DPoP key, so rebuild the signer if it changed
		if (dpopKey.d !== this.dpopKeyD) {
			this.dpopKeyD = dpopKey.d;
			this.dpopFetch = this.createDpopFetch(dpopKey);
		}
	}

	/**
	 * gets the current stored session, verifying subject ownership.
	 *
	 * @param refresh true to force refresh, false to allow stale, 'auto' for normal
	 * @param options additional retrieval options
	 * @returns current stored session
	 */
	private async getSessionData(
		refresh: boolean | 'auto',
		options?: { staleAccessToken?: string; signal?: AbortSignal },
	): Promise<StoredSession> {
		const session = await this.sessionGetter.getSession(this.sessionId, refresh, options);
		if (session.tokenSet.sub !== this.sub) {
			throw new TokenInvalidError(this.sub, `stored session sub mismatch`, {
				sessionId: this.sessionId,
			});
		}
		this.adoptDpopKey(session.dpopKey);
		return session;
	}

	/**
	 * gets information about the current token.
	 *
	 * @param options refresh mode (`true`, `false`, `'auto'`) or options object
	 * @returns token information
	 */
	async getTokenInfo(options?: boolean | 'auto' | GetTokenInfoOptions): Promise<TokenInfo> {
		const refresh = typeof options === 'object' ? (options.refresh ?? 'auto') : (options ?? 'auto');
		const signal = typeof options === 'object' ? options.signal : undefined;

		const { tokenSet } = await this.getSessionData(refresh, { signal });
		const expiresAt = tokenSet.expires_at != null ? new Date(tokenSet.expires_at) : undefined;

		return {
			expiresAt,
			get expired() {
				return expiresAt != null ? expiresAt.getTime() < Date.now() - 5_000 : undefined;
			},
			scope: tokenSet.scope,
			iss: tokenSet.iss,
			aud: tokenSet.aud,
			sub: tokenSet.sub,
		};
	}

	/**
	 * signs out and revokes the session.
	 *
	 * @param options revoke options
	 */
	async signOut(options?: { signal?: AbortSignal }): Promise<void> {
		const signal = options?.signal;
		const stored = await this.sessionGetter.getStored(this.sessionId, { signal });
		if (stored === undefined) {
			return;
		}

		// delete locally before revoking so concurrent refreshes observe the deletion immediately
		await this.sessionGetter.deleteStored(
			this.sessionId,
			new TokenRevokedError(this.sub, undefined, { sessionId: this.sessionId }),
			this.sub,
		);

		await this.server.revoke(stored.tokenSet.refresh_token ?? stored.tokenSet.access_token, { signal });
	}

	/**
	 * makes an authenticated request to the user's PDS.
	 *
	 * automatically refreshes tokens if needed and retries on auth failure.
	 *
	 * if the PDS rejects a token that hasn't expired and the session can no longer be refreshed, the PDS's 401
	 * response is returned instead of throwing.
	 *
	 * @param pathname path relative to the PDS URL
	 * @param init fetch init options
	 * @returns fetch response
	 * @throws {TokenRefreshError} if the token has expired and the session was deleted, revoked, or cannot be
	 *   refreshed
	 * @throws if the request is aborted, or a refresh fails for a reason that doesn't invalidate the session
	 */
	async handle(pathname: string, init?: RequestInit): Promise<Response> {
		const signal = init?.signal ?? undefined;

		// try with current token (auto-refresh if stale)
		const { tokenSet } = await this.getSessionData('auto', { signal });

		const serviceOrigin = new URL(tokenSet.aud).origin;
		const initialUrl = new URL(pathname, serviceOrigin);

		// never attach credentials if an absolute URL targeting another origin was passed
		if (initialUrl.origin !== serviceOrigin) {
			return (0, this.fetch)(initialUrl, init);
		}

		const initialAuth = `${tokenSet.token_type} ${tokenSet.access_token}`;

		const headers = new Headers(init?.headers);
		headers.set('Authorization', initialAuth);

		const initialResponse = await this.dpopFetch(initialUrl, { ...init, headers });

		// a 401 from a cross-origin redirect (e.g. presigned S3 blob URL) says nothing about our PDS token
		if (!isResponseFromOrigin(initialResponse, serviceOrigin) || !isInvalidTokenResponse(initialResponse)) {
			return initialResponse;
		}

		// refresh only if the stored session still carries the rejected access token
		let freshTokenSet: StoredSession['tokenSet'];
		try {
			({ tokenSet: freshTokenSet } = await this.getSessionData('auto', {
				staleAccessToken: tokenSet.access_token,
				signal,
			}));
		} catch (err) {
			if (isSessionInvalidError(err)) {
				return initialResponse;
			}

			// the session may still be good, returning the 401 would make it look revoked.
			// cancelling rejects if the body has already errored, e.g. from an abort
			initialResponse.body?.cancel().catch(() => {});
			throw err;
		}

		// can't retry if body was a stream (already consumed)
		if (init?.body instanceof ReadableStream) {
			return initialResponse;
		}

		await initialResponse.body?.cancel();

		// retry with fresh token
		const freshServiceOrigin = new URL(freshTokenSet.aud).origin;
		const freshUrl = new URL(pathname, freshServiceOrigin);

		if (freshUrl.origin !== freshServiceOrigin) {
			headers.delete('Authorization');
			return (0, this.fetch)(freshUrl, { ...init, headers });
		}

		const freshAuth = `${freshTokenSet.token_type} ${freshTokenSet.access_token}`;
		headers.set('Authorization', freshAuth);

		const freshResponse = await this.dpopFetch(freshUrl, { ...init, headers });

		// if still failing after refresh, delete only if no newer session replaced this token concurrently
		if (isResponseFromOrigin(freshResponse, freshServiceOrigin) && isInvalidTokenResponse(freshResponse)) {
			await this.sessionGetter.deleteIfTokenMatches(
				this.sessionId,
				freshTokenSet.access_token,
				new TokenInvalidError(this.sub, undefined, { sessionId: this.sessionId }),
				this.sub,
			);
		}

		return freshResponse;
	}
}

/** checks whether the response originated from `origin`, as opposed to another origin reached via redirect. */
const isResponseFromOrigin = (response: Response, origin: string): boolean => {
	if (!response.redirected) {
		return true;
	}

	try {
		return new URL(response.url).origin === origin;
	} catch {
		return false;
	}
};

/**
 * checks if a response indicates an invalid token.
 *
 * @see {@link https://datatracker.ietf.org/doc/html/rfc6750#section-3}
 * @see {@link https://datatracker.ietf.org/doc/html/rfc9449#name-resource-server-provided-no}
 */
const isInvalidTokenResponse = (response: Response): boolean => {
	if (response.status !== 401) {
		return false;
	}

	const wwwAuth = response.headers.get('WWW-Authenticate');
	if (wwwAuth == null) {
		return false;
	}

	return (
		(wwwAuth.startsWith('Bearer ') || wwwAuth.startsWith('DPoP ')) &&
		wwwAuth.includes('error="invalid_token"')
	);
};
