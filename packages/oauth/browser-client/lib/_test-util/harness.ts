import type { ActorResolver } from '@atcute/identity-resolver';
import type { Did } from '@atcute/lexicons';
import { fromBase64Url } from '@atcute/multibase';
import { decodeUtf8From } from '@atcute/uint8array';

import { afterEach, beforeEach, vi } from 'vitest';

import { configureOAuth } from '../config.ts';
import { generateDpopKey } from '../crypto.ts';
import type { AuthorizationServerMetadata, ProtectedResourceMetadata, Session } from '../types.ts';

export const TEST_DID: Did = 'did:plc:ia76kvnndjutgedggx2ibrem';
export const OTHER_DID: Did = 'did:plc:otheruser0000000000000000';
export const TEST_PDS = 'https://pds.example.com';
export const TEST_ISSUER = 'https://auth.example.com';
export const CLIENT_ID = 'https://app.example.com/client-metadata.json';
export const REDIRECT_URI = 'https://app.example.com/callback';

export class MemoryStorage implements Storage {
	#data = new Map<string, string>();
	failWrites = false;
	failReads = false;

	get length(): number {
		if (this.failReads) {
			throw new DOMException('Security error', 'SecurityError');
		}
		return this.#data.size;
	}

	clear(): void {
		this.#data.clear();
	}

	getItem(key: string): string | null {
		if (this.failReads) {
			throw new DOMException('Security error', 'SecurityError');
		}
		return this.#data.get(key) ?? null;
	}

	key(index: number): string | null {
		if (this.failReads) {
			throw new DOMException('Security error', 'SecurityError');
		}
		return Array.from(this.#data.keys())[index] ?? null;
	}

	removeItem(key: string): void {
		if (this.failWrites) {
			throw new DOMException('Security error', 'SecurityError');
		}
		this.#data.delete(key);
	}

	setItem(key: string, value: string): void {
		if (this.failWrites) {
			throw new DOMException('Quota exceeded', 'QuotaExceededError');
		}
		this.#data.set(key, value);
	}
}

export class MockLockManager {
	#queues = new Map<string, Promise<void>>();
	#waiters: { count: number; resolve: () => void }[] = [];
	requestCount = 0;
	lastLockName: string | undefined;

	/** resolves once `count` requests have been made, whether they hold the lock or are queued for it */
	async waitForRequests(count: number): Promise<void> {
		if (this.requestCount < count) {
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push({ count, resolve });
			await promise;
		}
	}

	async request<T>(
		name: string,
		optionsOrCb: LockOptions | ((lock: Lock | null) => Promise<T> | T),
		maybeCb?: (lock: Lock | null) => Promise<T> | T,
	): Promise<T> {
		this.requestCount++;
		this.lastLockName = name;
		for (const { count, resolve } of this.#waiters) {
			if (this.requestCount >= count) {
				resolve();
			}
		}

		const options: LockOptions = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
		const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;

		options.signal?.throwIfAborted();

		const prev = this.#queues.get(name) ?? Promise.resolve();
		const next = Promise.withResolvers<void>();
		const tail = prev.then(() => next.promise);
		this.#queues.set(name, tail);

		try {
			if (options.signal) {
				await new Promise<void>((resolve, reject) => {
					const onAbort = () => reject(options.signal!.reason);
					options.signal!.addEventListener('abort', onAbort, { once: true });
					void prev.then(() => {
						options.signal!.removeEventListener('abort', onAbort);
						resolve();
					});
				});
			} else {
				await prev;
			}

			return await cb({ name, mode: options.mode ?? 'exclusive' });
		} finally {
			next.resolve();
			if (this.#queues.get(name) === tail) {
				this.#queues.delete(name);
			}
		}
	}
}

// oxlint-disable-next-line typescript/no-explicit-any
export const decodeJwtSegment = (segment: string): Record<string, any> => {
	return JSON.parse(decodeUtf8From(fromBase64Url(segment)));
};

export const asRequest = (input: RequestInfo | URL): Request => {
	if (!(input instanceof Request)) {
		throw new TypeError(`expected Request`);
	}
	return input;
};

export const getRequestUrl = (input: RequestInfo | URL): string => {
	if (typeof input === 'string') {
		return input;
	}
	if (input instanceof URL) {
		return input.href;
	}
	return input.url;
};

export const makePrMetadata = (
	overrides?: Partial<ProtectedResourceMetadata>,
): ProtectedResourceMetadata => ({
	resource: TEST_PDS,
	authorization_servers: [TEST_ISSUER],
	...overrides,
});

export const makeAsMetadata = (
	overrides?: Partial<AuthorizationServerMetadata>,
): AuthorizationServerMetadata => {
	const issuer = overrides?.issuer ?? TEST_ISSUER;
	return {
		issuer,
		authorization_endpoint: `${issuer}/oauth/authorize`,
		token_endpoint: `${issuer}/oauth/token`,
		revocation_endpoint: `${issuer}/oauth/revoke`,
		pushed_authorization_request_endpoint: `${issuer}/oauth/par`,
		client_id_metadata_document_supported: true,
		response_types_supported: ['code'],
		...overrides,
	};
};

export const makeSession = async (
	tokenOverrides?: Partial<Session['token']>,
	infoOverrides?: Partial<Session['info']>,
): Promise<Session> => {
	const dpopKey = await generateDpopKey();
	return {
		dpopKey,
		info: {
			sub: TEST_DID,
			aud: TEST_PDS,
			server: {
				issuer: TEST_ISSUER,
				token_endpoint: `${TEST_ISSUER}/oauth/token`,
				revocation_endpoint: `${TEST_ISSUER}/oauth/revoke`,
			},
			...infoOverrides,
		},
		token: {
			scope: 'atproto',
			type: 'DPoP',
			access: 'access-1',
			refresh: 'refresh-1',
			expires_at: Date.now() + 300_000,
			...tokenOverrides,
		},
	};
};

/** builds a token response, with no refresh token unless given */
export const makeTokenResponse = (body: { access_token: string } & Record<string, unknown>): Response => {
	return Response.json({
		token_type: 'DPoP',
		scope: 'atproto',
		sub: TEST_DID,
		expires_in: 3600,
		...body,
	});
};

export const makeInvalidTokenResponse = ({
	scheme = 'DPoP',
	body,
}: { scheme?: string; body?: string } = {}): Response => {
	return new Response(body, {
		status: 401,
		headers: { 'www-authenticate': `${scheme} error="invalid_token"` },
	});
};

/**
 * holds back `setTimeout` callbacks scheduled for exactly `ms`, so that a test can act while the code under
 * test is known to be waiting. undone by the hooks of {@link useTestEnv}.
 *
 * @param ms delay to intercept
 * @returns promise that resolves once a wait has started, and a function that ends it
 */
export const holdTimeout = (ms: number): { started: Promise<void>; release: () => void } => {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const original = globalThis.setTimeout;

	const hold = (callback: () => void, delay?: number, ...args: unknown[]): unknown => {
		if (delay !== ms) {
			return Reflect.apply(original, globalThis, [callback, delay, ...args]);
		}

		void released.promise.then(callback);
		started.resolve();
		return undefined;
	};

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setTimeout carries runtime-specific statics
	vi.spyOn(globalThis, 'setTimeout').mockImplementation(hold as typeof setTimeout);

	return { started: started.promise, release: () => released.resolve() };
};

export const postChannelMessage = (channel: BroadcastChannel, message: unknown): void => {
	// oxlint-disable-next-line unicorn/require-post-message-target-origin
	channel.postMessage(message);
};

export interface TestEnv {
	localStore: MemoryStorage;
	sessionStore: MemoryStorage;
	lockManager: MockLockManager;
	storagePrefix: string;
	mockFetch: ReturnType<typeof vi.fn<typeof fetch>>;
	resolveIdentity: ReturnType<typeof vi.fn<ActorResolver['resolve']>>;
	identityResolver: ActorResolver;
}

/** registers vitest beforeEach/afterEach hooks wiring browser globals and configureOAuth. */
export const useTestEnv = (): TestEnv => {
	const initIdentity = vi.fn<ActorResolver['resolve']>(async () => ({
		did: TEST_DID,
		handle: 'alice.example.com' as const,
		pds: TEST_PDS,
	}));
	const env: TestEnv = {
		localStore: new MemoryStorage(),
		sessionStore: new MemoryStorage(),
		lockManager: new MockLockManager(),
		storagePrefix: '',
		mockFetch: vi.fn<typeof fetch>(),
		resolveIdentity: initIdentity,
		identityResolver: { resolve: initIdentity },
	};

	beforeEach(() => {
		env.localStore = new MemoryStorage();
		env.sessionStore = new MemoryStorage();
		env.lockManager = new MockLockManager();
		env.storagePrefix = `atcute-test-${Math.random().toString(36).slice(2)}`;
		env.mockFetch = vi.fn<typeof fetch>();

		vi.stubGlobal('localStorage', env.localStore);
		vi.stubGlobal('sessionStorage', env.sessionStore);
		vi.stubGlobal('fetch', env.mockFetch);
		vi.stubGlobal('navigator', { locks: env.lockManager });

		env.resolveIdentity = vi.fn(async () => ({
			did: TEST_DID,
			handle: 'alice.example.com' as const,
			pds: TEST_PDS,
		}));
		env.identityResolver = { resolve: env.resolveIdentity };

		configureOAuth({
			metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
			identityResolver: env.identityResolver,
			storageName: env.storagePrefix,
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	return env;
};
