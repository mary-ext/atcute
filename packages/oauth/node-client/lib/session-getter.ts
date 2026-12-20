import type { Did } from '@atcute/lexicons';

import {
	AuthMethodUnsatisfiableError,
	OAuthResponseError,
	TokenInvalidError,
	TokenRefreshError,
	TokenRevokedError,
} from './errors.ts';
import type { OAuthServerFactory } from './oauth-server-factory.ts';
import type { SessionStore, StoredSession } from './types/sessions.ts';
import { CachedGetter, type GetCachedOptions } from './utils/cached-getter.ts';
import type { LockFunction } from './utils/lock.ts';
import type { GetOptions } from './utils/store.ts';

export type { SessionStore, StoredSession };

export type SessionEventType = 'updated' | 'deleted';

export interface SessionUpdatedEvent {
	type: 'updated';
	sub: Did;
	sessionId: string;
	session: StoredSession;
}

export interface SessionDeletedEvent {
	type: 'deleted';
	sub: Did;
	sessionId: string;
	cause: unknown;
}

export type SessionEvent = SessionUpdatedEvent | SessionDeletedEvent;

export type SessionEventListener = (event: SessionEvent) => void;

export interface SessionGetterOptions {
	/** session store */
	sessionStore: SessionStore;
	/** server factory for creating OAuthServerAgent */
	serverFactory: OAuthServerFactory;
	/**
	 * lock function for coordinating token refresh across processes.
	 *
	 * only needed for multi-process/distributed deployments where multiple instances might try to refresh the
	 * same session concurrently. single-process deployments can omit this.
	 */
	requestLock?: LockFunction;
}

/** grace wait before checking for a concurrent refresh when no distributed lock is configured */
const CONCURRENT_REFRESH_DELAY_MS = 1_000;

/**
 * manages session retrieval and automatic token refresh.
 *
 * wraps a session store with caching and staleness checking. automatically refreshes tokens when they're
 * about to expire.
 */
export class SessionGetter extends CachedGetter<string, StoredSession> {
	private readonly listeners: Set<SessionEventListener>;
	private readonly requestLock: LockFunction | undefined;
	private readonly reconciledSessions: WeakSet<StoredSession>;

	constructor(options: SessionGetterOptions) {
		const { sessionStore, serverFactory, requestLock } = options;

		const listeners = new Set<SessionEventListener>();
		const reconciledSessions = new WeakSet<StoredSession>();
		// errors marked here mean the session was already deleted concurrently, so deleteOnError shouldn't re-delete
		const alreadyDeletedErrors = new WeakSet<object>();

		const dispatch = (event: SessionEvent): void => {
			for (const listener of listeners) {
				try {
					listener(event);
				} catch {
					// ignore listener errors
				}
			}
		};

		const readStored = async (sessionId: string): Promise<StoredSession | undefined> => {
			const session = await sessionStore.get(sessionId);
			if (session !== undefined && !isValidStoredSession(session)) {
				const err = new TokenInvalidError(sessionId, `stored session is malformed`, { sessionId });
				await sessionStore.delete(sessionId);
				throw err;
			}
			return session;
		};

		super(
			// getter function - refreshes the token
			async (sessionId, opts, storedSession) => {
				if (storedSession === undefined) {
					throw new TokenRefreshError(sessionId, 'session was deleted by another process', {
						sessionId,
					});
				}

				const { dpopKey, authMethod, tokenSet, clientId } = storedSession;

				if (!tokenSet.refresh_token) {
					throw new TokenRefreshError(tokenSet.sub, 'no refresh token available', { sessionId });
				}

				const server = await serverFactory.fromIssuer(tokenSet.iss, authMethod, dpopKey, {
					signal: opts.signal,
					clientId,
				});

				// don't abort after this point - refresh tokens are single-use
				opts.signal?.throwIfAborted();

				try {
					const newTokenSet = await server.refresh(tokenSet, { signal: opts.signal });

					if (tokenSet.sub !== newTokenSet.sub) {
						throw new TokenRefreshError(tokenSet.sub, 'token set sub mismatch after refresh', {
							sessionId,
						});
					}

					const refreshed: StoredSession = {
						dpopKey,
						authMethod: server.authMethod,
						tokenSet: newTokenSet,
						clientId,
					};

					// re-check storage before persisting so we never resurrect a signed-out session or clobber a re-login
					const current = await readStored(sessionId);
					if (current === undefined) {
						await server.revoke(newTokenSet.refresh_token ?? newTokenSet.access_token);
						const err = new TokenRefreshError(tokenSet.sub, `session was deleted during refresh`, {
							sessionId,
						});
						alreadyDeletedErrors.add(err);
						throw err;
					}

					if (hasSessionChanged(current, storedSession)) {
						// if a re-login minted a new DPoP key, clean up our now-orphaned grant
						if (current.dpopKey.d !== dpopKey.d) {
							await server.revoke(newTokenSet.refresh_token ?? newTokenSet.access_token);
						}
						reconciledSessions.add(current);
						return current;
					}

					return refreshed;
				} catch (cause) {
					if (cause instanceof OAuthResponseError && cause.status === 400) {
						// invalid_grant means token was revoked or already spent by another process
						if (cause.error === 'invalid_grant') {
							// without a distributed lock, another process may have just rotated the single-use refresh token
							if (!requestLock) {
								await sleep(CONCURRENT_REFRESH_DELAY_MS);
								const current = await readStored(sessionId);
								if (current !== undefined && hasSessionChanged(current, storedSession)) {
									reconciledSessions.add(current);
									return current;
								}
							}

							const msg = cause.errorDescription ?? 'session was revoked';
							throw new TokenRefreshError(tokenSet.sub, msg, { cause, sessionId });
						}

						// invalid_client means the AS permanently rejects this client for this grant
						if (cause.error === 'invalid_client') {
							const msg = cause.errorDescription ?? 'client authentication rejected';
							throw new TokenRefreshError(tokenSet.sub, msg, { cause, sessionId });
						}
					}

					if (cause instanceof TokenRefreshError && cause.sessionId === undefined) {
						throw new TokenRefreshError(cause.sub, cause.message, {
							cause: cause.cause ?? cause,
							sessionId,
						});
					}

					throw cause;
				}
			},
			sessionStore,
			{
				isStale(_sessionId, { tokenSet }) {
					if (tokenSet.expires_at == null) {
						return false;
					}

					// refresh within a randomized 10-40s window before expiry, capped at 20% of token lifetime
					// so short-lived tokens aren't treated as immediately stale
					let maxBuffer = 40_000;
					let minBuffer = 10_000;
					if (tokenSet.issued_at != null) {
						const lifetime = Math.max(0, tokenSet.expires_at - tokenSet.issued_at);
						maxBuffer = Math.min(40_000, lifetime * 0.2);
						minBuffer = Math.min(10_000, maxBuffer * 0.25);
					}

					const buffer = minBuffer + (maxBuffer - minBuffer) * Math.random();
					return tokenSet.expires_at < Date.now() + buffer;
				},
				async onStoreError(err, sessionId, session) {
					const { tokenSet, dpopKey, authMethod, clientId } = session;
					const errors: unknown[] = [err];

					if (!(err instanceof AuthMethodUnsatisfiableError)) {
						try {
							const server = await serverFactory.fromIssuer(tokenSet.iss, authMethod, dpopKey, {
								clientId,
							});
							await server.revoke(tokenSet.refresh_token ?? tokenSet.access_token);
						} catch (revokeErr) {
							errors.push(revokeErr);
						}
					}

					// the previous refresh token was already spent, so delete the now-invalid stored session
					try {
						await sessionStore.delete(sessionId);
						dispatch({ type: 'deleted', sub: tokenSet.sub, sessionId, cause: err });
					} catch (deleteErr) {
						errors.push(deleteErr);
					}

					if (errors.length > 1) {
						// oxlint-disable-next-line preserve-caught-error -- original error preserved in AggregateError
						throw new AggregateError(errors, `failed to store refreshed session`);
					}

					throw err;
				},
				deleteOnError(err) {
					if (typeof err === 'object' && err !== null && alreadyDeletedErrors.has(err)) {
						return false;
					}

					return (
						err instanceof TokenRefreshError ||
						err instanceof TokenRevokedError ||
						err instanceof TokenInvalidError ||
						err instanceof AuthMethodUnsatisfiableError
					);
				},
			},
		);

		this.listeners = listeners;
		this.reconciledSessions = reconciledSessions;
		this.requestLock = requestLock;
	}

	/**
	 * adds a listener for session events.
	 *
	 * @param listener listener to invoke on session updates and deletions
	 * @returns unsubscribe function
	 */
	addEventListener(listener: SessionEventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** removes a session event listener. */
	removeEventListener(listener: SessionEventListener): void {
		this.listeners.delete(listener);
	}

	private dispatchEvent(event: SessionEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch {
				// ignore listener errors
			}
		}
	}

	override async getStored(sessionId: string, options?: GetOptions): Promise<StoredSession | undefined> {
		const session = await super.getStored(sessionId, options);
		if (session !== undefined && !isValidStoredSession(session)) {
			const err = new TokenInvalidError(sessionId, `stored session is malformed`, { sessionId });
			await this.deleteStored(sessionId, err);
			throw err;
		}
		return session;
	}

	override async setStored(sessionId: string, session: StoredSession): Promise<void> {
		if (this.reconciledSessions.has(session)) {
			this.reconciledSessions.delete(session);
			return;
		}
		await super.setStored(sessionId, session);
		this.dispatchEvent({ type: 'updated', sub: session.tokenSet.sub, sessionId, session });
	}

	override async deleteStored(
		sessionId: string,
		cause?: unknown,
		sessionOrSub?: StoredSession | Did,
	): Promise<void> {
		const sub = typeof sessionOrSub === 'string' ? sessionOrSub : sessionOrSub?.tokenSet.sub;
		await super.deleteStored(sessionId, cause);
		if (sub !== undefined) {
			this.dispatchEvent({ type: 'deleted', sub, sessionId, cause });
		}
	}

	/**
	 * deletes a stored session only if its current access token matches `accessToken`.
	 *
	 * avoids wiping a newer session written by a concurrent re-login.
	 *
	 * @param sessionId session ID
	 * @param accessToken rejected access token that triggered deletion
	 * @param cause reason for deletion
	 * @param sub user's DID
	 */
	async deleteIfTokenMatches(
		sessionId: string,
		accessToken: string,
		cause: unknown,
		sub: Did,
	): Promise<void> {
		const run = async (): Promise<void> => {
			const current = await this.getStored(sessionId);
			if (current !== undefined && current.tokenSet.access_token === accessToken) {
				await this.deleteStored(sessionId, cause, sub);
			}
		};

		if (this.requestLock) {
			await this.requestLock(`oauth-session-${sessionId}`, run);
		} else {
			await run();
		}
	}

	/**
	 * gets a session, optionally forcing a refresh.
	 *
	 * @param sessionId session ID (user's DID by default)
	 * @param refresh true to force refresh, false to allow stale, 'auto' for normal behavior
	 * @param options additional retrieval options
	 * @returns session data
	 */
	async getSession(
		sessionId: string,
		refresh: boolean | 'auto' = 'auto',
		options?: { staleAccessToken?: string; signal?: AbortSignal },
	): Promise<StoredSession> {
		const staleAccessToken = options?.staleAccessToken;
		return this.get(sessionId, {
			noCache: refresh === true,
			allowStale: refresh === false,
			signal: options?.signal,
			isStale:
				staleAccessToken !== undefined
					? (session) => session.tokenSet.access_token === staleAccessToken
					: undefined,
		});
	}

	override async get(sessionId: string, options?: GetCachedOptions<StoredSession>): Promise<StoredSession> {
		const timeout = AbortSignal.timeout(30_000);
		const signal = options?.signal !== undefined ? AbortSignal.any([options.signal, timeout]) : timeout;

		let session: StoredSession;
		if (this.requestLock) {
			session = await this.requestLock(`oauth-session-${sessionId}`, async () => {
				return await super.get(sessionId, { ...options, signal });
			});
		} else {
			session = await super.get(sessionId, { ...options, signal });
		}

		return session;
	}
}

const hasSessionChanged = (current: StoredSession, previous: StoredSession): boolean => {
	return (
		current.dpopKey.d !== previous.dpopKey.d ||
		current.tokenSet.access_token !== previous.tokenSet.access_token ||
		current.tokenSet.refresh_token !== previous.tokenSet.refresh_token
	);
};

const isValidStoredSession = (value: unknown): value is StoredSession => {
	if (typeof value !== 'object' || value === null) {
		return false;
	}

	if (!('dpopKey' in value) || typeof value.dpopKey !== 'object' || value.dpopKey === null) {
		return false;
	}

	if (!('authMethod' in value) || typeof value.authMethod !== 'object' || value.authMethod === null) {
		return false;
	}

	if (!('tokenSet' in value) || typeof value.tokenSet !== 'object' || value.tokenSet === null) {
		return false;
	}

	const { tokenSet } = value;
	return (
		'sub' in tokenSet &&
		typeof tokenSet.sub === 'string' &&
		'iss' in tokenSet &&
		typeof tokenSet.iss === 'string' &&
		'aud' in tokenSet &&
		typeof tokenSet.aud === 'string' &&
		'access_token' in tokenSet &&
		typeof tokenSet.access_token === 'string'
	);
};

const sleep = (ms: number): Promise<void> => {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
};
