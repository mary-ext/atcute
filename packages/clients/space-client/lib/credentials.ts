import type { ComAtprotoSpaceAuthorizeSpaceSync } from '@atcute/atproto';
import { Client, ClientResponseError, ok, simpleFetchHandler } from '@atcute/client';
import {
	type DidKeyString,
	type P256PrivateKey,
	P256PrivateKeyExportable,
	type PrivateKey,
} from '@atcute/crypto';
import { getPdsEndpoint } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import {
	type Did,
	type GenericUri,
	type SpaceRef,
	type Tid,
	isDid,
	isSpaceRef,
	parseSpaceRef,
} from '@atcute/lexicons/syntax';
import { SpaceTokenError } from '@atcute/space';
import { createCredentialPopHeaders, formatSpaceCredentialAuth } from '@atcute/space/mac';
import {
	type UnsignedSpaceToken,
	buildClientAttestation,
	createClientAttestation,
	createDelegationToken,
	parseSpaceToken,
	spaceHostAud,
} from '@atcute/space/token';

import {
	FailedSpaceCredentialResolutionError,
	SpaceAccessDeniedError,
	type SpaceCredentialResolutionError,
	SpaceDelegationError,
	SpaceDeletedError,
	SpaceHostResolutionError,
	SpaceSuspendedError,
	SpaceTokenRejectedError,
} from './errors.ts';
import { assertValidPdsUrl } from './internal/pds.ts';

// #region public types

/** minted space credential paired with the P-256 key it is bound to */
export interface SpaceCredential {
	/** signed space credential JWT */
	readonly token: string;
	/** space ref the credential authorizes */
	readonly space: SpaceRef;
	/** P-256 keypair the credential is bound to */
	readonly keypair: P256PrivateKey;
	/** `did:key` of {@link keypair} */
	readonly keyId: DidKeyString;
	/** issuance timestamp in milliseconds since Unix epoch */
	readonly issuedAt: number;
	/** expiration timestamp in milliseconds since Unix epoch */
	readonly expiresAt: number;
	/** recommended renewal timestamp in milliseconds since Unix epoch */
	readonly renewAt: number;
	/** space revision returned by `authorizeSpaceSync`, omitted before the first update */
	readonly spaceRev?: Tid;
}

/** webhook notification endpoint and secret registered during `authorizeSpaceSync` */
export interface NotifyRegistration {
	/** base HTTPS URL receiving notification XRPC requests */
	readonly endpoint: GenericUri;
	/** opaque secret echoed back in notification bodies */
	readonly token: string;
}

/** produces a delegation token for `space`, or `undefined` for anonymous reads of public-read spaces */
export type DelegationTokenProvider = (
	space: SpaceRef,
	options?: { signal?: AbortSignal },
) => Promise<string | undefined>;

/** produces an OAuth client attestation JWT for a space host audience */
export type ClientAttestationProvider = (
	aud: `${Did}#atproto_pds`,
	options?: { signal?: AbortSignal },
) => Promise<string | undefined>;

/** produces a webhook registration renewed with each credential obtained for `space` */
export type NotifyRegistrationProvider = (
	space: SpaceRef,
	options?: { signal?: AbortSignal },
) => Promise<NotifyRegistration | undefined>;

/** options passed when resolving a space credential */
export interface ResolveSpaceCredentialOptions {
	/** abort signal for cancelling resolution */
	readonly signal?: AbortSignal;
	/** bypass cached credentials and re-authorize with the space authority */
	readonly noCache?: boolean;
}

/** resolves space credentials for a single principal */
export interface SpaceCredentialResolver {
	/**
	 * resolves an active space credential for `space`.
	 *
	 * @param space space ref to authorize
	 * @param options resolution options
	 * @returns active space credential
	 */
	resolve(space: SpaceRef, options?: ResolveSpaceCredentialOptions): Promise<SpaceCredential>;
	/**
	 * removes a cached credential for `space`. when `failed` is provided, only evicts if the cached entry
	 * matches `failed` and leaves any in-flight refresh running.
	 *
	 * @param space space ref to evict
	 * @param failed failed credential for compare-and-evict
	 */
	evict?(space: SpaceRef, failed?: SpaceCredential): void;
}

/** shared exchange options for {@link authorizeSpaceSync} and {@link XrpcSpaceCredentialResolver} */
export interface SpaceCredentialExchangeOptions {
	/** DID document resolver for locating the space authority's `#atproto_pds` endpoint */
	readonly didResolver: DidDocumentResolver;
	/** delegation token provider; omit for anonymous reads of public-read spaces */
	readonly delegationTokenProvider?: DelegationTokenProvider;
	/** client attestation provider for spaces restricted to specific OAuth clients */
	readonly clientAttestationProvider?: ClientAttestationProvider;
	/** webhook registration provider renewed with every credential */
	readonly notifyRegistrationProvider?: NotifyRegistrationProvider;
	/**
	 * renew credentials when within this many milliseconds of expiry, capped at half the credential's lifetime
	 *
	 * @default 60_000
	 */
	readonly leeway?: number;
	/** custom `fetch` implementation for `authorizeSpaceSync` requests */
	readonly fetch?: typeof globalThis.fetch;
}

/** options for {@link authorizeSpaceSync} */
export interface AuthorizeSpaceSyncOptions
	extends SpaceCredentialExchangeOptions, ResolveSpaceCredentialOptions {}

/** options for {@link XrpcSpaceCredentialResolver} */
export interface XrpcSpaceCredentialResolverOptions extends SpaceCredentialExchangeOptions {
	/**
	 * maximum cached credentials to retain before evicting expired or oldest entries
	 *
	 * @default 1024
	 */
	readonly maxEntries?: number;
}

/** options for constructing a {@link SpaceCredentialKeepalive} */
export interface SpaceCredentialKeepaliveOptions {
	/** credential resolver to keep warm */
	readonly credentialResolver: SpaceCredentialResolver;
	/** initial spaces to track */
	readonly spaces?: Iterable<SpaceRef>;
	/**
	 * maximum concurrent resolutions
	 *
	 * @default 4
	 */
	readonly concurrency?: number;
	/**
	 * initial retry delay in milliseconds after a transient failure
	 *
	 * @default 5_000
	 */
	readonly retryDelay?: number;
	/**
	 * maximum retry delay in milliseconds
	 *
	 * @default 300_000
	 */
	readonly maxRetryDelay?: number;
	/** abort signal to stop the keepalive */
	readonly signal?: AbortSignal;
	/** called when a space's credential is obtained or renewed */
	readonly onRenew?: (space: SpaceRef, credential: SpaceCredential) => void;
	/** called on renewal failure; terminal errors stop tracking the space */
	readonly onError?: (space: SpaceRef, error: unknown) => void;
}

// #endregion

// #region error classification helpers

const classifyAuthorizeError = (space: SpaceRef, err: unknown): SpaceCredentialResolutionError => {
	if (err instanceof ClientResponseError) {
		switch (err.error) {
			case 'SpaceDeleted': {
				return new SpaceDeletedError(space, { cause: err });
			}
			case 'SpaceNotFound': {
				return new SpaceAccessDeniedError(space, 'not_found', { cause: err });
			}
			case 'AccountNotAuthorized': {
				return new SpaceAccessDeniedError(space, 'account_not_authorized', { cause: err });
			}
			case 'AppNotAuthorized': {
				return new SpaceAccessDeniedError(space, 'app_not_authorized', { cause: err });
			}
			case 'NotAuthorized': {
				return new SpaceAccessDeniedError(space, 'not_authorized', { cause: err });
			}
			case 'RepoTakendown': {
				return new SpaceSuspendedError(space, 'takendown', { cause: err });
			}
			case 'RepoDeactivated': {
				return new SpaceSuspendedError(space, 'deactivated', { cause: err });
			}
			case 'RepoSuspended': {
				return new SpaceSuspendedError(space, 'suspended', { cause: err });
			}
			case 'InvalidDelegationToken': {
				return new SpaceTokenRejectedError(space, 'delegation', { cause: err });
			}
			case 'InvalidClientAttestation': {
				return new SpaceTokenRejectedError(space, 'client_attestation', { cause: err });
			}
		}
	}

	return new FailedSpaceCredentialResolutionError(space, { cause: err });
};

const isPossibleMigrationError = (err: SpaceCredentialResolutionError): boolean => {
	if (err instanceof FailedSpaceCredentialResolutionError) {
		return true;
	}
	if (err instanceof SpaceAccessDeniedError && err.reason === 'not_found') {
		return true;
	}
	if (err instanceof SpaceSuspendedError && err.reason === 'deactivated') {
		return true;
	}
	return false;
};

// #endregion

// #region credential exchange & resolver

const DEFAULT_CREDENTIAL_LEEWAY = 60_000;

const computeRenewAt = (issuedAt: number, expiresAt: number, leeway: number): number => {
	const lifetime = Math.max(0, expiresAt - issuedAt);
	const clampedLeeway = Number.isFinite(leeway) ? Math.max(0, leeway) : DEFAULT_CREDENTIAL_LEEWAY;
	const effectiveLeeway = Math.min(clampedLeeway, lifetime / 2);
	return expiresAt - effectiveLeeway;
};

/**
 * performs an uncached `com.atproto.space.authorizeSpaceSync` exchange against the space authority's PDS,
 * retrying once on rejected tokens or authority PDS migration.
 *
 * @param space space ref to authorize
 * @param options exchange and call options
 * @returns minted space credential bound to a fresh P-256 keypair
 * @throws {TypeError} if `space` is not a valid space ref
 * @throws {SpaceDeletedError} if the space was deleted
 * @throws {SpaceAccessDeniedError} if the space authority refuses access
 * @throws {SpaceSuspendedError} if the space authority account is taken down, deactivated, or suspended
 * @throws {SpaceTokenRejectedError} if the authority rejects the delegation or client attestation token
 * @throws {SpaceDelegationError} if `delegationTokenProvider` throws
 * @throws {FailedSpaceCredentialResolutionError} if DID resolution, network, or credential validation fails
 */
export const authorizeSpaceSync = async (
	space: SpaceRef,
	options: AuthorizeSpaceSyncOptions,
): Promise<SpaceCredential> => {
	if (!isSpaceRef(space)) {
		throw new TypeError(`invalid space ref: ${space}`);
	}

	const {
		didResolver,
		delegationTokenProvider,
		clientAttestationProvider,
		notifyRegistrationProvider,
		leeway = DEFAULT_CREDENTIAL_LEEWAY,
		fetch: fetchImpl = globalThis.fetch,
		signal,
		noCache,
	} = options;

	signal?.throwIfAborted();

	const { spaceDid } = parseSpaceRef(space);

	const resolveAuthorityPds = async (bypassCache: boolean): Promise<string> => {
		try {
			const doc = await didResolver.resolve(spaceDid, { signal, noCache: bypassCache });
			const pds = getPdsEndpoint(doc);
			if (!pds) {
				throw new SpaceHostResolutionError(
					`DID document for ${spaceDid} has no #atproto_pds endpoint`,
					'no_pds',
				);
			}
			return assertValidPdsUrl(pds, spaceDid);
		} catch (cause) {
			if (signal?.aborted) {
				throw cause;
			}
			throw new FailedSpaceCredentialResolutionError(space, { cause });
		}
	};

	const getDelegationToken = async (): Promise<string | undefined> => {
		if (!delegationTokenProvider) {
			return undefined;
		}
		try {
			return await delegationTokenProvider(space, { signal });
		} catch (cause) {
			if (signal?.aborted) {
				throw cause;
			}

			throw new SpaceDelegationError(space, { cause });
		}
	};

	const getClientAttestation = async (): Promise<string | undefined> => {
		if (!clientAttestationProvider) {
			return undefined;
		}

		try {
			return await clientAttestationProvider(spaceHostAud(spaceDid), { signal });
		} catch (cause) {
			if (signal?.aborted) {
				throw cause;
			}

			throw new FailedSpaceCredentialResolutionError(space, { cause });
		}
	};

	const getNotifyRegistration = async (): Promise<NotifyRegistration | undefined> => {
		if (!notifyRegistrationProvider) {
			return undefined;
		}

		try {
			return await notifyRegistrationProvider(space, { signal });
		} catch (cause) {
			if (signal?.aborted) {
				throw cause;
			}

			throw new FailedSpaceCredentialResolutionError(space, { cause });
		}
	};

	let usedNoCache = noCache === true;
	let [pds, delegationToken, clientAttestation, notify, keypair] = await Promise.all([
		resolveAuthorityPds(usedNoCache),
		getDelegationToken(),
		getClientAttestation(),
		getNotifyRegistration(),
		P256PrivateKeyExportable.createKeypair(),
	]);

	signal?.throwIfAborted();

	const keyId = await keypair.exportPublicKey('did');

	const exchange = async (
		service: string,
		delegation: string | undefined,
		attestation: string | undefined,
	): Promise<SpaceCredential> => {
		const hostClient = new Client({ handler: simpleFetchHandler({ service, fetch: fetchImpl }) });

		const input: ComAtprotoSpaceAuthorizeSpaceSync.$input = {
			space,
			credentialKey: keyId,
			delegationToken: delegation,
			clientAttestation: attestation,
			notify,
		};

		const output = await ok(
			hostClient.post('com.atproto.space.authorizeSpaceSync', {
				signal,
				input,
			}),
		);

		const parsedToken = parseSpaceToken('credential', output.credential);
		if (parsedToken.payload.iss !== spaceDid) {
			throw new SpaceTokenError(`space credential iss does not match space authority`, 'BadJwtIss');
		}
		if (parsedToken.payload.sub !== space) {
			throw new SpaceTokenError(`space credential sub does not match requested space`, 'BadJwtSub');
		}
		if (parsedToken.payload.cnf.kid !== keyId) {
			throw new SpaceTokenError(
				`space credential cnf.kid does not match requested credentialKey`,
				'BadJwtCnf',
			);
		}

		const issuedAt = parsedToken.payload.iat * 1000;
		const expiresAt = parsedToken.payload.exp * 1000;

		return {
			token: output.credential,
			space,
			keypair,
			keyId,
			issuedAt,
			expiresAt,
			renewAt: computeRenewAt(issuedAt, expiresAt, leeway),
			spaceRev: output.spaceRev,
		};
	};

	let retriedToken = false;
	let retriedMigration = false;

	while (true) {
		try {
			return await exchange(pds, delegationToken, clientAttestation);
		} catch (err) {
			if (signal?.aborted) {
				throw err;
			}

			const classified = classifyAuthorizeError(space, err);

			// retry once with fresh tokens when the authority rejects a single-use delegation or attestation token
			if (
				!retriedToken &&
				classified instanceof SpaceTokenRejectedError &&
				((classified.tokenType === 'delegation' && delegationTokenProvider !== undefined) ||
					(classified.tokenType === 'client_attestation' && clientAttestationProvider !== undefined))
			) {
				retriedToken = true;
				[delegationToken, clientAttestation] = await Promise.all([
					getDelegationToken(),
					getClientAttestation(),
				]);
				signal?.throwIfAborted();
				continue;
			}

			// if the authority DID came from cache, re-resolve once in case the authority migrated PDSes
			if (!retriedMigration && !usedNoCache && isPossibleMigrationError(classified)) {
				retriedMigration = true;
				usedNoCache = true;
				let freshPds: string;
				try {
					freshPds = await resolveAuthorityPds(true);
				} catch (didErr) {
					if (signal?.aborted) {
						throw didErr;
					}
					throw classified;
				}

				if (freshPds !== pds) {
					pds = freshPds;
					[delegationToken, clientAttestation] = await Promise.all([
						getDelegationToken(),
						getClientAttestation(),
					]);
					signal?.throwIfAborted();
					continue;
				}
			}

			throw classified;
		}
	}
};

interface InflightEntry {
	readonly promise: Promise<SpaceCredential>;
	readonly controller: AbortController;
	waiters: number;
}

/**
 * caching credential resolver backed by `com.atproto.space.authorizeSpaceSync`.
 *
 * deduplicates in-flight requests, renews credentials before expiry, and evicts entries on deletion or access
 * denial. create one instance per principal.
 */
export class XrpcSpaceCredentialResolver implements SpaceCredentialResolver {
	readonly #config: SpaceCredentialExchangeOptions;
	readonly #maxEntries: number;
	readonly #cached = new Map<SpaceRef, SpaceCredential>();
	readonly #inflight = new Map<SpaceRef, InflightEntry>();

	/**
	 * creates a new XRPC space credential resolver.
	 *
	 * @param options resolver options
	 */
	constructor(options: XrpcSpaceCredentialResolverOptions) {
		this.#config = {
			didResolver: options.didResolver,
			delegationTokenProvider: options.delegationTokenProvider,
			clientAttestationProvider: options.clientAttestationProvider,
			notifyRegistrationProvider: options.notifyRegistrationProvider,
			leeway: options.leeway ?? DEFAULT_CREDENTIAL_LEEWAY,
			fetch: options.fetch,
		};
		this.#maxEntries = options.maxEntries ?? 1024;
	}

	/**
	 * resolves an active space credential for `space`, returning a cached credential when fresh.
	 *
	 * @param space space ref to authorize
	 * @param options resolution options
	 * @returns active space credential
	 * @throws {TypeError} if `space` is not a valid space ref
	 * @throws {SpaceCredentialResolutionError} if authorization fails
	 */
	resolve(space: SpaceRef, options?: ResolveSpaceCredentialOptions): Promise<SpaceCredential> {
		if (!isSpaceRef(space)) {
			return Promise.reject(new TypeError(`invalid space ref: ${space}`));
		}

		const signal = options?.signal;
		if (signal?.aborted) {
			return Promise.reject(signal.reason);
		}

		const noCache = options?.noCache === true;
		if (!noCache) {
			const existing = this.#cached.get(space);
			if (existing !== undefined) {
				if (this.#isFresh(existing, Date.now())) {
					return Promise.resolve(existing);
				}

				this.#cached.delete(space);
			}
		}

		const pending = this.#inflight.get(space);
		if (pending !== undefined) {
			return this.#awaitEntry(pending, signal);
		}

		const controller = new AbortController();
		const entry: InflightEntry = {
			controller,
			waiters: 0,
			promise: authorizeSpaceSync(space, {
				...this.#config,
				signal: controller.signal,
				noCache,
			}).then(
				(cred) => {
					if (this.#inflight.get(space) === entry) {
						this.#inflight.delete(space);
						this.#cached.delete(space);

						if (this.#maxEntries > 0) {
							this.#cached.set(space, cred);
							if (this.#cached.size > this.#maxEntries) {
								this.#prune(Date.now());
							}
						}
					}
					return cred;
				},
				(err) => {
					if (this.#inflight.get(space) === entry) {
						this.#inflight.delete(space);
						if (err instanceof SpaceDeletedError || err instanceof SpaceAccessDeniedError) {
							this.#cached.delete(space);
						}
					}

					throw err;
				},
			),
		};

		this.#inflight.set(space, entry);
		return this.#awaitEntry(entry, signal);
	}

	/**
	 * removes a cached credential for `space`.
	 *
	 * when `failed` is provided, only evicts if the cached entry matches `failed` and leaves any in-flight
	 * refresh running; when omitted, also drops any in-flight refresh.
	 *
	 * @param space space ref to evict
	 * @param failed failed credential for compare-and-evict
	 */
	evict(space: SpaceRef, failed?: SpaceCredential): void {
		if (failed !== undefined) {
			const existing = this.#cached.get(space);
			if (existing !== undefined && (existing === failed || existing.token === failed.token)) {
				this.#cached.delete(space);
			}
			return;
		}

		this.#cached.delete(space);
		this.#inflight.delete(space);
	}

	#awaitEntry(entry: InflightEntry, signal: AbortSignal | undefined): Promise<SpaceCredential> {
		entry.waiters++;

		if (!signal) {
			return entry.promise.finally(() => {
				entry.waiters--;
			});
		}

		return new Promise<SpaceCredential>((resolve, reject) => {
			let settled = false;

			const onAbort = () => {
				if (settled) {
					return;
				}
				settled = true;
				entry.waiters--;
				if (entry.waiters === 0) {
					entry.controller.abort(signal.reason);
				}
				reject(signal.reason);
			};

			signal.addEventListener('abort', onAbort, { once: true });

			entry.promise.then(
				(cred) => {
					if (settled) {
						return;
					}
					settled = true;
					signal.removeEventListener('abort', onAbort);
					entry.waiters--;
					resolve(cred);
				},
				(err) => {
					if (settled) {
						return;
					}
					settled = true;
					signal.removeEventListener('abort', onAbort);
					entry.waiters--;
					reject(err);
				},
			);
		});
	}

	#isFresh(cred: SpaceCredential, now: number): boolean {
		return now < cred.renewAt;
	}

	#prune(now: number): void {
		for (const [key, cred] of this.#cached) {
			if (!this.#isFresh(cred, now)) {
				this.#cached.delete(key);
			}
		}

		while (this.#cached.size > this.#maxEntries) {
			const oldest = this.#cached.keys().next();
			if (oldest.done) {
				break;
			}
			this.#cached.delete(oldest.value);
		}
	}
}

// #endregion

// #region registration keepalive

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_KEEPALIVE_CONCURRENCY = 4;
const DEFAULT_KEEPALIVE_RETRY_DELAY = 5_000;
const DEFAULT_KEEPALIVE_MAX_RETRY_DELAY = 300_000;

interface KeepaliveEntry {
	readonly space: SpaceRef;
	timer: ReturnType<typeof setTimeout> | undefined;
	controller: AbortController | undefined;
	credential: SpaceCredential | undefined;
	failures: number;
	queued: boolean;
	running: boolean;
}

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
	if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function') {
		timer.unref();
	}
};

/**
 * keeps a set of spaces authorized by resolving each at its credential's {@link SpaceCredential.renewAt}.
 *
 * timers are unref'd when supported; call {@link stop} or pass a `signal` to cancel in-flight renewals.
 */
export class SpaceCredentialKeepalive {
	readonly #resolver: SpaceCredentialResolver;
	readonly #concurrency: number;
	readonly #retryDelay: number;
	readonly #maxRetryDelay: number;
	readonly #controller = new AbortController();
	readonly #signal: AbortSignal;
	readonly #onRenew: ((space: SpaceRef, credential: SpaceCredential) => void) | undefined;
	readonly #onError: ((space: SpaceRef, error: unknown) => void) | undefined;

	readonly #entries = new Map<SpaceRef, KeepaliveEntry>();
	readonly #queue: KeepaliveEntry[] = [];
	#active = 0;

	/**
	 * creates a new `SpaceCredentialKeepalive`.
	 *
	 * @param options keepalive options
	 * @throws {RangeError} if `concurrency`, `retryDelay`, or `maxRetryDelay` is invalid
	 * @throws {TypeError} if any space in `spaces` is not a valid space ref
	 */
	constructor(options: SpaceCredentialKeepaliveOptions) {
		const concurrency = options.concurrency ?? DEFAULT_KEEPALIVE_CONCURRENCY;
		if (!Number.isInteger(concurrency) || concurrency < 1) {
			throw new RangeError(`concurrency must be a positive integer`);
		}

		const retryDelay = options.retryDelay ?? DEFAULT_KEEPALIVE_RETRY_DELAY;
		if (!Number.isFinite(retryDelay) || retryDelay <= 0) {
			throw new RangeError(`retryDelay must be a positive finite number`);
		}

		const maxRetryDelay = options.maxRetryDelay ?? Math.max(retryDelay, DEFAULT_KEEPALIVE_MAX_RETRY_DELAY);
		if (!Number.isFinite(maxRetryDelay) || maxRetryDelay <= 0) {
			throw new RangeError(`maxRetryDelay must be a positive finite number`);
		}

		const initialSpaces: SpaceRef[] = [];
		if (options.spaces !== undefined) {
			for (const space of options.spaces) {
				if (!isSpaceRef(space)) {
					throw new TypeError(`invalid space ref: ${space}`);
				}
				initialSpaces.push(space);
			}
		}

		this.#resolver = options.credentialResolver;
		this.#concurrency = concurrency;
		this.#retryDelay = retryDelay;
		this.#maxRetryDelay = Math.max(retryDelay, maxRetryDelay);
		this.#signal =
			options.signal !== undefined
				? AbortSignal.any([options.signal, this.#controller.signal])
				: this.#controller.signal;
		this.#onRenew = options.onRenew;
		this.#onError = options.onError;

		if (this.#signal.aborted) {
			return;
		}

		this.#signal.addEventListener(
			'abort',
			() => {
				for (const entry of this.#entries.values()) {
					entry.queued = false;
					if (entry.timer !== undefined) {
						clearTimeout(entry.timer);
						entry.timer = undefined;
					}
					if (entry.controller !== undefined) {
						entry.controller.abort();
						entry.controller = undefined;
					}
				}

				this.#entries.clear();
				this.#queue.length = 0;
			},
			{ once: true },
		);

		for (const space of initialSpaces) {
			this.add(space);
		}
	}

	/** number of tracked spaces */
	get size(): number {
		return this.#entries.size;
	}

	/**
	 * checks whether `space` is tracked.
	 *
	 * @param space space ref to check
	 * @returns whether `space` is tracked
	 */
	has(space: SpaceRef): boolean {
		return this.#entries.has(space);
	}

	/**
	 * starts keeping `space` authorized.
	 *
	 * @param space space ref to add
	 * @throws {TypeError} if `space` is not a valid space ref
	 */
	add(space: SpaceRef): void {
		if (!isSpaceRef(space)) {
			throw new TypeError(`invalid space ref: ${space}`);
		}
		if (this.#signal.aborted || this.#entries.has(space)) {
			return;
		}

		const entry: KeepaliveEntry = {
			space,
			timer: undefined,
			controller: undefined,
			credential: undefined,
			failures: 0,
			queued: false,
			running: false,
		};

		this.#entries.set(space, entry);
		this.#enqueue(entry);
	}

	/**
	 * stops keeping `space` authorized and cancels any pending renewal.
	 *
	 * @param space space ref to remove
	 * @returns whether `space` was tracked
	 */
	delete(space: SpaceRef): boolean {
		const entry = this.#entries.get(space);
		if (entry === undefined) {
			return false;
		}

		this.#entries.delete(space);
		entry.queued = false;
		if (entry.timer !== undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		if (entry.controller !== undefined) {
			entry.controller.abort();
			entry.controller = undefined;
		}

		return true;
	}

	/** stops renewing all spaces and cancels pending renewals. */
	stop(): void {
		if (!this.#signal.aborted) {
			this.#controller.abort();
		}
	}

	/** disposes the keepalive by calling {@link stop}. */
	[Symbol.dispose](): void {
		this.stop();
	}

	#enqueue(entry: KeepaliveEntry): void {
		if (this.#signal.aborted || entry.queued || entry.running || this.#entries.get(entry.space) !== entry) {
			return;
		}

		entry.queued = true;
		this.#queue.push(entry);
		this.#drain();
	}

	#drain(): void {
		while (!this.#signal.aborted && this.#active < this.#concurrency && this.#queue.length > 0) {
			const entry = this.#queue.shift()!;
			entry.queued = false;
			if (this.#entries.get(entry.space) !== entry) {
				continue;
			}

			this.#active++;
			entry.running = true;
			void this.#run(entry);
		}
	}

	async #run(entry: KeepaliveEntry): Promise<void> {
		const controller = new AbortController();
		entry.controller = controller;
		const prev = entry.credential;

		try {
			let cred: SpaceCredential;
			try {
				cred = await this.#resolver.resolve(entry.space, { signal: controller.signal });
				if (this.#signal.aborted || this.#entries.get(entry.space) !== entry) {
					return;
				}

				// if the timer woke slightly before `renewAt` (or a custom resolver returned the same
				// credential), bypass the cache so we actually renew instead of spinning
				if (prev !== undefined && cred.token === prev.token) {
					cred = await this.#resolver.resolve(entry.space, {
						signal: controller.signal,
						noCache: true,
					});
					if (this.#signal.aborted || this.#entries.get(entry.space) !== entry) {
						return;
					}
				}
			} catch (err) {
				if (this.#signal.aborted || controller.signal.aborted || this.#entries.get(entry.space) !== entry) {
					return;
				}

				if (err instanceof SpaceDeletedError || err instanceof SpaceAccessDeniedError) {
					this.#entries.delete(entry.space);
					this.#onError?.(entry.space, err);
					return;
				}

				entry.failures++;
				this.#onError?.(entry.space, err);
				if (this.#signal.aborted || this.#entries.get(entry.space) !== entry) {
					return;
				}

				const delay = Math.min(this.#retryDelay * 2 ** Math.min(entry.failures - 1, 30), this.#maxRetryDelay);
				this.#scheduleAt(entry, Date.now() + delay);
				return;
			}

			entry.credential = cred;
			entry.failures = 0;
			this.#onRenew?.(entry.space, cred);
			if (this.#signal.aborted || this.#entries.get(entry.space) !== entry) {
				return;
			}

			const now = Date.now();
			const nextAt = cred.renewAt > now ? cred.renewAt : now + this.#retryDelay;
			this.#scheduleAt(entry, nextAt);
		} finally {
			if (entry.controller === controller) {
				entry.controller = undefined;
			}
			entry.running = false;
			this.#active--;
			this.#drain();
		}
	}

	#scheduleAt(entry: KeepaliveEntry, targetMs: number): void {
		if (entry.timer !== undefined) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}

		if (this.#signal.aborted || this.#entries.get(entry.space) !== entry) {
			return;
		}

		const remaining = targetMs - Date.now();
		const wait = Math.min(Math.max(0, remaining), MAX_TIMEOUT_MS);
		const timer = setTimeout(() => {
			entry.timer = undefined;
			if (this.#signal.aborted || this.#entries.get(entry.space) !== entry) {
				return;
			}
			if (wait === MAX_TIMEOUT_MS && targetMs - Date.now() > 0) {
				this.#scheduleAt(entry, targetMs);
				return;
			}
			this.#enqueue(entry);
		}, wait);

		unrefTimer(timer);
		entry.timer = timer;
	}
}

// #endregion

// #region credential PoP headers

// RFC 9421 PoP headers cover only `authorization` and `atproto-space-audience`, so they can be
// safely reused per (credential, audience) for the lifetime of the credential object.
const popHeaderCache = new WeakMap<SpaceCredential, Map<Did, Promise<Record<string, string>>>>();

/**
 * creates RFC 9421 proof-of-possession headers (`Authorization`, `Atproto-Space-Audience`, `Signature-Input`,
 * `Signature`) presenting `credential` to `audience`.
 *
 * headers are cached per `(credential, audience)` for the lifetime of `credential`; each call returns a fresh
 * shallow copy.
 *
 * @param credential active space credential
 * @param audience target DID (repo owner, space authority, or service DID)
 * @returns request headers record
 * @throws {TypeError} if `audience` is not a valid DID
 */
export const credentialHeaders = async (
	credential: SpaceCredential,
	audience: Did,
): Promise<Record<string, string>> => {
	if (!isDid(audience)) {
		throw new TypeError(`invalid audience DID: ${audience}`);
	}

	let byAudience = popHeaderCache.get(credential);
	if (byAudience === undefined) {
		byAudience = new Map();
		popHeaderCache.set(credential, byAudience);
	}

	let cached = byAudience.get(audience);
	if (cached === undefined) {
		const promise = createCredentialPopHeaders({
			authorization: formatSpaceCredentialAuth(credential.token),
			audience,
			keypair: credential.keypair,
		}).then(
			({ headers }) => headers,
			(err) => {
				if (byAudience.get(audience) === promise) {
					byAudience.delete(audience);
				}
				throw err;
			},
		);
		byAudience.set(audience, promise);
		cached = promise;
	}

	return { ...(await cached) };
};

// #endregion

// #region token provider helpers

/**
 * creates a {@link DelegationTokenProvider} backed by `com.atproto.space.getDelegationToken` on a user's PDS
 * client.
 *
 * @param client authenticated user PDS client
 * @returns delegation token provider
 */
export const delegationTokenProviderFromClient = (client: Client): DelegationTokenProvider => {
	return async (space, options) => {
		const output = await ok(
			client.get('com.atproto.space.getDelegationToken', {
				signal: options?.signal,
				params: { space },
			}),
		);

		return output.token;
	};
};

/**
 * creates a {@link DelegationTokenProvider} that self-signs `atproto-space-delegation+jwt` tokens with a
 * service account's `#atproto` keypair.
 *
 * @param options signing options
 * @returns delegation token provider
 */
export const delegationTokenProviderFromKeypair = (options: {
	/** service account DID */
	readonly did: Did;
	/** service account `#atproto` signing keypair */
	readonly keypair: PrivateKey;
	/**
	 * token lifetime in seconds
	 *
	 * @default 60
	 */
	readonly expiresIn?: number;
}): DelegationTokenProvider => {
	return (space) => {
		const { spaceDid } = parseSpaceRef(space);
		return createDelegationToken({
			iss: options.did,
			sub: space,
			aud: spaceHostAud(spaceDid),
			keypair: options.keypair,
			expiresIn: options.expiresIn,
		});
	};
};

/**
 * creates a {@link ClientAttestationProvider} that signs `atproto-client-attestation+jwt` tokens with an
 * `@atcute/crypto` keypair.
 *
 * @param options signing options
 * @returns client attestation provider
 */
export const clientAttestationProviderFromKeypair = (options: {
	/** OAuth client ID */
	readonly clientId: string;
	/** client signing keypair */
	readonly keypair: PrivateKey;
	/** key ID in the client's JWKS */
	readonly kid?: string;
	/**
	 * attestation lifetime in seconds
	 *
	 * @default 60
	 */
	readonly expiresIn?: number;
}): ClientAttestationProvider => {
	return (aud) => {
		return createClientAttestation({
			clientId: options.clientId,
			aud,
			keypair: options.keypair,
			kid: options.kid,
			expiresIn: options.expiresIn,
		});
	};
};

/**
 * creates a {@link ClientAttestationProvider} backed by an external JWT signer (such as
 * `@atcute/oauth-crypto`, `jose`, or a KMS).
 *
 * @param options signing options
 * @returns client attestation provider
 */
export const clientAttestationProviderFromSigner = (options: {
	/** OAuth client ID */
	readonly clientId: string;
	/** callback that signs the unsigned token header and payload into a compact JWS */
	readonly sign: (
		token: UnsignedSpaceToken<'client_attestation'>,
		options?: { signal?: AbortSignal },
	) => string | Promise<string>;
	/** key ID in the client's JWKS */
	readonly kid?: string;
	/**
	 * attestation lifetime in seconds
	 *
	 * @default 60
	 */
	readonly expiresIn?: number;
}): ClientAttestationProvider => {
	return async (aud, callOptions) => {
		const unsigned = buildClientAttestation({
			clientId: options.clientId,
			aud,
			kid: options.kid,
			expiresIn: options.expiresIn,
		});
		return options.sign(unsigned, callOptions);
	};
};

// #endregion
