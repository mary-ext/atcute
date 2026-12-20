import type { Awaitable } from '../types/misc.ts';

/** options for store get operations */
export interface GetOptions {
	/** abort signal for cancellation */
	signal?: AbortSignal;
}

/**
 * key-value store interface for sessions, states, and caches.
 *
 * implementations can be synchronous or asynchronous.
 */
export interface Store<K, V> {
	/**
	 * gets a value by key.
	 *
	 * @param key lookup key
	 * @param options get options (e.g., abort signal)
	 * @returns value if found, undefined otherwise
	 */
	get(key: K, options?: GetOptions): Awaitable<V | undefined>;

	/**
	 * sets a value for the given key.
	 *
	 * @param key storage key
	 * @param value value to store
	 */
	set(key: K, value: V): Awaitable<void>;

	/**
	 * deletes a value by key.
	 *
	 * @param key key to delete
	 */
	delete(key: K): Awaitable<void>;

	/** clears all entries from the store. */
	clear(): Awaitable<void>;
}

/**
 * wraps a cache store so that backend errors are silently ignored (best-effort caching).
 *
 * @param store underlying cache store
 * @returns store wrapper that swallows errors
 */
export const swallowStoreErrors = <K, V>(store: Store<K, V>): Store<K, V> => {
	return {
		async get(key, options) {
			try {
				return await store.get(key, options);
			} catch {
				return undefined;
			}
		},
		async set(key, value) {
			try {
				await store.set(key, value);
			} catch {
				// ignore cache write errors
			}
		},
		async delete(key) {
			try {
				await store.delete(key);
			} catch {
				// ignore cache delete errors
			}
		},
		async clear() {
			try {
				await store.clear();
			} catch {
				// ignore cache clear errors
			}
		},
	};
};
