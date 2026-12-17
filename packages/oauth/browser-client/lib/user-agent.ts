import type { FetchHandlerObject } from '@atcute/client';
import type { Did } from '@atcute/lexicons';

import { type DpopProofSigner, createDpopProofSigner } from './crypto.ts';
import { dpopFetch } from './dpop.ts';
import { hasWwwAuthError } from './http.ts';
import { type SessionGetOptions, getSession, signOut } from './sessions.ts';
import type { Session } from './types.ts';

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
	 * @param pathname request path relative to the PDS URL
	 * @param init fetch RequestInit options
	 * @returns fetch response
	 */
	async handle(pathname: string, init?: RequestInit): Promise<Response> {
		const signal = init?.signal ?? undefined;
		let session = await this.getSession(signal ? { signal } : undefined);

		const headers = new Headers(init?.headers);
		let url = new URL(pathname, session.info.aud);
		headers.set('authorization', `${session.token.type} ${session.token.access}`);

		const response = await dpopFetch(this.#sign, 'resource-server', url, { ...init, headers });
		if (!hasWwwAuthError(response, ['Bearer ', 'DPoP '], 'invalid_token')) {
			return response;
		}

		const rejected = session.token.access;
		try {
			session = await this.getSession({ staleAccessToken: rejected, signal });
		} catch {
			return response;
		}

		// stream already consumed, cannot retry
		if (init?.body instanceof ReadableStream) {
			return response;
		}

		await response.body?.cancel();

		url = new URL(pathname, session.info.aud);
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
