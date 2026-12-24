import type { Did } from '@atcute/lexicons';
import { isDid } from '@atcute/lexicons/syntax';

import type { DpopPrivateJwk, PersistedAuthorizationServerMetadata, Session } from './types.ts';

export interface StoredRecord<V> {
	value: V;
	revision: number;
}

export interface StoredState {
	dpopKey: DpopPrivateJwk;
	metadata: PersistedAuthorizationServerMetadata;
	verifier: string;
	state: unknown;
	sub?: Did;
	aud?: string;
}

interface Envelope<T> {
	value: T;
	expiresAt: number | null;
	revision: number;
}

/** freshest session envelope known for a DID, from our own writes or another document's broadcast */
interface ObservedSession {
	envelope: Envelope<Session>;
	/** set when our own write failed to reach localStorage */
	unpersisted?: boolean;
}

interface SyncMessage {
	store: string;
	key: string;
	envelope: Envelope<Session> | null;
	revision: number;
}

interface NonceEntry {
	value: string;
	updatedAt: number;
}

const STATE_TTL = 10 * 60 * 1_000;

let sessionPrefix = 'atcute-oauth:sessions:';
let statePrefix = 'atcute-oauth:states:';
let noncePrefix = 'atcute-oauth:nonce:';
let channel: BroadcastChannel | undefined;
let storage: Storage | undefined;

/** highest revision this document has issued */
let lastRevision = 0;

const observedSessions = new Map<string, ObservedSession>();
const sessionWatchers = new Set<(sub: Did) => void>();
const nonceCache = new Map<string, NonceEntry>();

const isExpired = (expiresAt: number | null | undefined, now: number): boolean => {
	return expiresAt != null && now > expiresAt;
};

/**
 * Firefox keeps running scripts for a while as it quits, where the `localStorage` getter throws but a held
 * reference still works. going through the getter then would make stored sessions look deleted.
 */
const getStorage = (): Storage => (storage ??= localStorage);

// oxlint-disable-next-line typescript/no-explicit-any
const readStorageObject = (key: string): Record<string, any> | undefined => {
	try {
		const raw = getStorage().getItem(key);
		if (raw === null) {
			return;
		}

		const parsed = JSON.parse(raw);
		if (parsed !== null && typeof parsed === 'object') {
			return parsed;
		}
	} catch {
		// ignore storage or JSON parse errors
	}
};

const removeStorageItem = (key: string): void => {
	try {
		getStorage().removeItem(key);
	} catch {
		// ignore write errors
	}
};

const notifySessionWatchers = (sub: Did): void => {
	for (const watcher of sessionWatchers) {
		watcher(sub);
	}
};

const ingestSession = (sub: Did, envelope: Envelope<Session> | null, revision: number): void => {
	if (envelope === null) {
		// storage is authoritative for absence; a tombstone would shadow a later write
		observedSessions.delete(sub);
		notifySessionWatchers(sub);
		return;
	}

	const current = observedSessions.get(sub);
	// equal revision carries nothing new, and displacing it could drop an unpersisted write
	if (current !== undefined && current.envelope.revision >= revision) {
		return;
	}

	const normalized: Envelope<Session> = { ...envelope, revision };
	observedSessions.set(sub, { envelope: normalized });
	notifySessionWatchers(sub);
};

const publishSession = (sub: Did, envelope: Envelope<Session> | null, revision: number): void => {
	try {
		// oxlint-disable-next-line unicorn/require-post-message-target-origin
		channel?.postMessage({ store: 'sessions', key: sub, envelope, revision } satisfies SyncMessage);
	} catch {
		// ignore broadcast errors
	}
};

/**
 * resets singleton store state and binds cross-tab session sync to `name`.
 *
 * @param name storage key prefix
 */
export const initStore = (name: string): void => {
	channel?.close();
	channel = undefined;

	sessionPrefix = `${name}:sessions:`;
	statePrefix = `${name}:states:`;
	noncePrefix = `${name}:nonce:`;
	lastRevision = 0;
	observedSessions.clear();
	nonceCache.clear();

	storage = undefined;
	try {
		getStorage();
	} catch {
		// storage is denied or missing, callers run into the same error on use
	}

	if (typeof BroadcastChannel !== 'undefined') {
		const next = new BroadcastChannel(`${name}:sync`);
		next.addEventListener('message', (ev: MessageEvent<SyncMessage>) => {
			const data = ev.data;
			if (data !== null && typeof data === 'object' && data.store === 'sessions' && isDid(data.key)) {
				ingestSession(data.key, data.envelope, data.revision);
			}
		});
		channel = next;
	}
};

// #region sessions

const readStoredSession = (sub: Did): Envelope<Session> | undefined => {
	const parsed = readStorageObject(sessionPrefix + sub);
	if (parsed === undefined) {
		return;
	}

	parsed.revision ??= 0;
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	return parsed as Envelope<Session>;
};

const readSessionEnvelope = (sub: Did): Envelope<Session> | undefined => {
	const stored = readStoredSession(sub);
	const entry = observedSessions.get(sub);

	if (entry === undefined) {
		return stored;
	}

	if (stored === undefined) {
		// deletions clear observedSessions, so absence here means our storage view lags
		return entry.envelope;
	}

	return entry.envelope.revision > stored.revision ? entry.envelope : stored;
};

export const readSessionRecord = (sub: Did): StoredRecord<Session> | undefined => {
	const envelope = readSessionEnvelope(sub);
	if (envelope === undefined) {
		return;
	}

	if (isExpired(envelope.expiresAt, Date.now())) {
		removeStorageItem(sessionPrefix + sub);
		observedSessions.delete(sub);
		return;
	}

	return { value: envelope.value, revision: envelope.revision };
};

export const writeSessionRecord = (sub: Did, session: Session): void => {
	const previous = readSessionEnvelope(sub);

	// keep climbing across delete+recreate so a stale observer never overrides a fresh write
	const revision = Math.max((previous?.revision ?? 0) + 1, lastRevision + 1, Date.now());
	lastRevision = revision;

	const envelope: Envelope<Session> = {
		value: session,
		expiresAt: session.token.refresh ? null : (session.token.expires_at ?? null),
		revision: revision,
	};

	try {
		getStorage().setItem(sessionPrefix + sub, JSON.stringify(envelope));
	} catch (err) {
		// keep in memory for this document, but don't broadcast an unpersisted copy
		observedSessions.set(sub, { envelope, unpersisted: true });
		notifySessionWatchers(sub);
		throw err;
	}

	observedSessions.set(sub, { envelope });
	notifySessionWatchers(sub);
	publishSession(sub, envelope, revision);
};

export const deleteSessionRecord = (sub: Did): void => {
	removeStorageItem(sessionPrefix + sub);
	observedSessions.delete(sub);
	notifySessionWatchers(sub);
	publishSession(sub, null, 0);
};

export const listSessionKeys = (): Did[] => {
	const candidates: Did[] = [];
	const seen = new Set<string>();

	for (const [sub, entry] of observedSessions) {
		if (entry.unpersisted && isDid(sub)) {
			seen.add(sub);
			candidates.push(sub);
		}
	}

	try {
		for (let idx = 0, len = getStorage().length; idx < len; idx++) {
			const key = getStorage().key(idx);
			if (key === null || !key.startsWith(sessionPrefix)) {
				continue;
			}

			const sub = key.slice(sessionPrefix.length);
			if (!seen.has(sub) && isDid(sub)) {
				seen.add(sub);
				candidates.push(sub);
			}
		}
	} catch {
		// ignore read errors
	}

	const subs: Did[] = [];
	for (let idx = 0, len = candidates.length; idx < len; idx++) {
		const sub = candidates[idx]!;
		if (readSessionRecord(sub) !== undefined) {
			subs.push(sub);
		}
	}

	return subs;
};

export const watchSessions = (listener: (sub: Did) => void): (() => void) => {
	sessionWatchers.add(listener);

	return () => {
		sessionWatchers.delete(listener);
	};
};

// #endregion

// #region states

export const readState = (sid: string): StoredState | undefined => {
	const key = statePrefix + sid;
	const parsed = readStorageObject(key);
	if (parsed === undefined) {
		return;
	}

	if (isExpired(parsed.expiresAt, Date.now())) {
		removeStorageItem(key);
		return;
	}

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion
	return parsed.value as StoredState;
};

export const writeState = (sid: string, state: StoredState): void => {
	const now = Date.now();

	// opportunistically sweep expired pending login states
	try {
		const expired: string[] = [];
		for (let idx = 0, len = getStorage().length; idx < len; idx++) {
			const key = getStorage().key(idx);
			if (key === null || !key.startsWith(statePrefix)) {
				continue;
			}

			const parsed = readStorageObject(key);
			if (parsed === undefined || isExpired(parsed.expiresAt, now)) {
				expired.push(key);
			}
		}

		for (let idx = 0, len = expired.length; idx < len; idx++) {
			removeStorageItem(expired[idx]!);
		}
	} catch {
		// ignore cleanup errors
	}

	getStorage().setItem(
		statePrefix + sid,
		JSON.stringify({
			value: state,
			expiresAt: now + STATE_TTL,
		}),
	);
};

export const deleteState = (sid: string): void => {
	removeStorageItem(statePrefix + sid);
};

// #endregion

// #region dpop nonces

const cacheNonce = (origin: string, entry: NonceEntry): void => {
	if (nonceCache.size >= 64) {
		nonceCache.clear();
	}
	nonceCache.set(origin, entry);
};

export const getDpopNonce = (origin: string): NonceEntry | undefined => {
	const cached = nonceCache.get(origin);
	if (cached !== undefined) {
		return cached;
	}

	try {
		const raw = sessionStorage.getItem(noncePrefix + origin);
		if (raw === null) {
			return;
		}

		const sep = raw.indexOf('\n');
		if (sep === -1) {
			return;
		}

		const updatedAt = Number(raw.slice(0, sep));
		const value = raw.slice(sep + 1);
		if (!Number.isFinite(updatedAt)) {
			return;
		}

		const entry: NonceEntry = { value, updatedAt };
		cacheNonce(origin, entry);
		return entry;
	} catch {
		return;
	}
};

export const setDpopNonce = (origin: string, value: string): void => {
	const updatedAt = Date.now();
	cacheNonce(origin, { value, updatedAt });

	try {
		sessionStorage.setItem(noncePrefix + origin, `${updatedAt}\n${value}`);
	} catch {
		// ignore write errors; in-memory cache still holds it
	}
};

// #endregion
