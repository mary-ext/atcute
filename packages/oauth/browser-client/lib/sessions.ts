import type { Did } from '@atcute/lexicons';

import { onPersistError, storageName } from './config.ts';
import { OAuthResponseError, TokenRefreshError } from './errors.ts';
import { refreshTokens, revokeToken } from './server.ts';
import {
	type StoredRecord,
	deleteSessionRecord,
	listSessionKeys,
	readSessionRecord,
	watchSessions,
	writeSessionRecord,
} from './store.ts';
import type { Session } from './types.ts';

/** options controlling {@link getSession} retrieval and refresh behavior. */
export interface SessionGetOptions {
	/** abort signal for cancelling while waiting on the cross-tab refresh lock */
	signal?: AbortSignal;
	/**
	 * refresh only while the stored session still carries this access token, so that callers reacting to the
	 * same rejected token converge on a single refresh.
	 */
	staleAccessToken?: string;
}

/** how long to wait for another document's rotation to reach us before giving up on a grant */
const RECONCILE_TIMEOUT = 2_000;

/**
 * latest session revision per DID whose grant was found to be dead, so that callers queued on the lock don't
 * each spend a request and {@link RECONCILE_TIMEOUT} rediscovering it. any newer session has a new revision.
 */
const deadGrants = new Map<Did, { revision: number; cause: OAuthResponseError }>();

const getLockManager = (): LockManager => {
	const locks = globalThis.navigator?.locks as LockManager | undefined;
	if (locks === undefined) {
		throw new Error(`Web Locks API is unavailable, a secure context is required`);
	}

	return locks;
};

const isTokenUsable = ({ token }: Session): boolean => {
	const expires = token.expires_at;
	return expires == null || Date.now() + 60_000 <= expires;
};

const isSessionSatisfactory = (session: Session, staleToken: string | undefined): boolean => {
	if (staleToken !== undefined) {
		return session.token.access !== staleToken;
	}

	return isTokenUsable(session);
};

/** waits up to {@link RECONCILE_TIMEOUT} for the stored session to move off `revision` */
const waitForNewerRevision = async (
	sub: Did,
	revision: number,
): Promise<StoredRecord<Session> | undefined> => {
	const readIfChanged = (): StoredRecord<Session> | undefined => {
		const record = readSessionRecord(sub);
		return record !== undefined && record.revision !== revision ? record : undefined;
	};

	const existing = readIfChanged();
	if (existing !== undefined) {
		return existing;
	}

	let unwatch: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		return await new Promise<StoredRecord<Session> | undefined>((resolve) => {
			// check storage one last time in case a rotation landed without a broadcast reaching us
			timer = setTimeout(() => resolve(readIfChanged()), RECONCILE_TIMEOUT);

			unwatch = watchSessions((key) => {
				if (key === sub) {
					const updated = readIfChanged();
					if (updated !== undefined) {
						resolve(updated);
					}
				}
			});
		});
	} finally {
		clearTimeout(timer);
		unwatch?.();
	}
};

const refreshRecord = async (
	sub: Did,
	record: StoredRecord<Session>,
): Promise<{ rotated: boolean; session: Session }> => {
	const { dpopKey, info, token } = record.value;

	const dead = deadGrants.get(sub);
	if (dead !== undefined && dead.revision === record.revision) {
		throw new TokenRefreshError(sub, `session was revoked`, { cause: dead.cause });
	}

	try {
		const newToken = await refreshTokens(info.server, dpopKey, info.sub, token);

		return { rotated: true, session: { dpopKey, info, token: newToken } };
	} catch (cause) {
		if (cause instanceof OAuthResponseError && cause.status === 400 && cause.error === 'invalid_grant') {
			// refresh tokens rotate on every use, so this reads the same whether another document spent it or the
			// server revoked the session; wait briefly for their rotation before giving up
			const reconciled = await waitForNewerRevision(sub, record.revision);
			if (reconciled !== undefined) {
				return { rotated: false, session: reconciled.value };
			}

			deadGrants.set(sub, { revision: record.revision, cause });
			throw new TokenRefreshError(sub, `session was revoked`, { cause });
		}

		throw cause;
	}
};

/**
 * synchronously reads a stored session for `sub` without refreshing or acquiring a lock.
 *
 * @param sub subject DID
 * @returns stored session, or `undefined` if none is stored
 */
export const getStoredSession = (sub: Did): Session | undefined => {
	return readSessionRecord(sub)?.value;
};

/**
 * retrieves an active session for `sub`, refreshing it under a cross-tab Web Lock when stale or rejected.
 *
 * @param sub subject DID
 * @param options retrieval and refresh options
 * @returns active session
 * @throws {TokenRefreshError} if the session was deleted, revoked, or cannot be refreshed
 */
export const getSession = async (sub: Did, options?: SessionGetOptions): Promise<Session> => {
	const signal = options?.signal;
	signal?.throwIfAborted();

	const staleToken = options?.staleAccessToken;

	// lock-free fast path when the stored session already satisfies the request
	const initial = readSessionRecord(sub);
	if (initial === undefined) {
		throw new TokenRefreshError(sub, `session deleted`);
	}

	if (isSessionSatisfactory(initial.value, staleToken)) {
		return initial.value;
	}

	const run = async (): Promise<Session> => {
		const record = readSessionRecord(sub);
		if (record === undefined) {
			throw new TokenRefreshError(sub, `session deleted`);
		}

		if (isSessionSatisfactory(record.value, staleToken)) {
			return record.value;
		}

		const { rotated, session } = await refreshRecord(sub, record);

		if (rotated) {
			const current = readSessionRecord(sub);
			if (current === undefined) {
				// deleted (e.g. sign-out) while our refresh was in flight; don't resurrect the session
				await revokeToken(
					session.info.server,
					session.dpopKey,
					session.token.refresh ?? session.token.access,
				);
				throw new TokenRefreshError(sub, `session deleted`);
			}

			if (current.revision !== record.revision) {
				// replaced (e.g. reauthorization elsewhere) while refreshing; don't clobber the newer session
				if (current.value.dpopKey.d !== session.dpopKey.d) {
					await revokeToken(
						session.info.server,
						session.dpopKey,
						session.token.refresh ?? session.token.access,
					);
				}

				return current.value;
			}

			storeSession(sub, session);
		}

		return session;
	};

	const lockOptions: LockOptions = signal !== undefined ? { signal } : {};
	return getLockManager().request(`${storageName}:${sub}`, lockOptions, run);
};

/**
 * persists a session to storage, reporting storage failures via `onPersistError` without losing the in-memory
 * copy.
 *
 * @param sub subject DID
 * @param newSession session to persist
 */
export const storeSession = (sub: Did, newSession: Session): void => {
	try {
		writeSessionRecord(sub, newSession);
	} catch (err) {
		// not fatal, the store keeps the session in memory; only surviving a reload is lost
		onPersistError?.(sub, err);
	}
};

/**
 * removes a stored session without contacting the authorization server.
 *
 * @param sub subject DID
 */
export const deleteStoredSession = (sub: Did): void => {
	deleteSessionRecord(sub);
};

/**
 * lists DIDs that currently have an unexpired session stored.
 *
 * @returns stored subject DIDs
 */
export const listStoredSessions = (): Did[] => {
	return listSessionKeys();
};

/**
 * deletes the stored session locally and revokes its token at the authorization server.
 *
 * @param sub subject DID
 */
export const signOut = async (sub: Did): Promise<void> => {
	const record = readSessionRecord(sub);
	if (record === undefined) {
		return;
	}

	// delete locally before awaiting revocation so concurrent refreshes see the deletion immediately
	deleteSessionRecord(sub);

	const { dpopKey, info, token } = record.value;
	await revokeToken(info.server, dpopKey, token.refresh ?? token.access);
};
