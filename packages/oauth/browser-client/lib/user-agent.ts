import type { FetchHandlerObject } from '@atcute/client';
import type { Did } from '@atcute/lexicons';

import { type DpopProofSigner, createDpopProofSigner } from './crypto.ts';
import { dpopFetch } from './dpop.ts';
import { TokenRefreshError } from './errors.ts';
import { hasWwwAuthError } from './http.ts';
import { type SessionGetOptions, getSession, signOut } from './sessions.ts';
import type { Session } from './types.ts';

const isSameOrigin = (url: URL, base: string): boolean => {
	return url.origin === new URL(base).origin;
};

/** authenticated fetch handler for a user's PDS, compatible with `@atcute/client`. */
export class OAuthUserAgent implements FetchHandlerObject {
	#sign: DpopProofSigner;

	/** latest session snapshot adopted by this agent */
	session: Session;

	/** @param session initial OAuth session */
	constructor(session: Session) {
		this.session = session;
		this.#sign = createDpopProofSigner(session.dpopKey);
	}

	/** authenticated user's subject DID. */
	get sub(): Did {
		return this.session.info.sub;
	}

	/**
	 * retrieves the latest session for this user, updating this agent's cached session and DPoP signer.
	 *
	 * @param options session retrieval options
	 * @returns active session
	 */
	async getSession(options?: SessionGetOptions): Promise<Session> {
		const session = await getSession(this.session.info.sub, options);
		this.#adoptSession(session);
		return session;
	}

	/** revokes and deletes this user's session. */
	signOut(): Promise<void> {
		return signOut(this.session.info.sub);
	}

	/**
	 * sends an authenticated request to the user's PDS, refreshing tokens automatically when stale or rejected.
	 *
	 * if the PDS rejects a token that hasn't expired and the session can no longer be refreshed, the PDS's 401
	 * response is returned instead of throwing.
	 *
	 * credentials are only sent to the PDS, a request for any other origin goes out without them.
	 *
	 * @param pathname request path relative to the PDS URL
	 * @param init fetch RequestInit options
	 * @returns fetch response
	 * @throws {TokenRefreshError} if the token has expired and the session was deleted, revoked, or cannot be
	 *   refreshed
	 * @throws if the request is aborted, or a refresh fails for a reason that doesn't invalidate the session
	 */
	async handle(pathname: string, init?: RequestInit): Promise<Response> {
		const signal = init?.signal ?? undefined;
		let session = await this.getSession(signal ? { signal } : undefined);

		let url = new URL(pathname, session.info.aud);
		if (!isSameOrigin(url, session.info.aud)) {
			return await fetch(url, init);
		}

		const headers = new Headers(init?.headers);
		headers.set('authorization', `${session.token.type} ${session.token.access}`);

		const response = await dpopFetch(this.#sign, 'resource-server', url, { ...init, headers });
		if (!hasWwwAuthError(response, ['Bearer ', 'DPoP '], 'invalid_token')) {
			return response;
		}

		const rejected = session.token.access;
		try {
			session = await this.getSession({ staleAccessToken: rejected, signal });
		} catch (err) {
			if (err instanceof TokenRefreshError) {
				return response;
			}

			// the session may still be good, returning the 401 would make it look revoked.
			// cancelling rejects if the body has already errored, e.g. from an abort
			response.body?.cancel().catch(() => {});
			throw err;
		}

		// stream already consumed, cannot retry
		if (init?.body instanceof ReadableStream) {
			return response;
		}

		await response.body?.cancel();

		url = new URL(pathname, session.info.aud);
		if (!isSameOrigin(url, session.info.aud)) {
			// the account has moved to another PDS, and this is an absolute URL to the previous one
			return await fetch(url, init);
		}

		headers.set('authorization', `${session.token.type} ${session.token.access}`);

		return await dpopFetch(this.#sign, 'resource-server', url, { ...init, headers });
	}

	#adoptSession(session: Session): void {
		// a reauthorization elsewhere mints a new DPoP key, so rebuild the signer if it changed
		if (session.dpopKey.d !== this.session.dpopKey.d) {
			this.#sign = createDpopProofSigner(session.dpopKey);
		}

		this.session = session;
	}
}
