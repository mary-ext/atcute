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

/** a minted space credential paired with the P-256 key it is bound to */
export interface SpaceCredential {
	readonly token: string;
	readonly space: SpaceRef;
	readonly keypair: P256PrivateKey;
	readonly keyId: DidKeyString;
	/** issuance timestamp in milliseconds since Unix epoch */
	readonly issuedAt: number;
	/** expiration timestamp in milliseconds since Unix epoch */
	readonly expiresAt: number;
	/** current space revision returned by `authorizeSpaceSync`, if any */
	readonly spaceRev?: Tid;
}

/** webhook notification endpoint and opaque secret registered during `authorizeSpaceSync` */
export interface NotifyRegistration {
	readonly endpoint: GenericUri;
	readonly token: string;
}

/** produces a delegation token for `space` (or `undefined` for anonymous/public-read spaces) */
export type DelegationTokenProvider = (
	space: SpaceRef,
	options?: { signal?: AbortSignal },
) => Promise<string | undefined>;

/** produces an OAuth client attestation JWT addressed to a space host audience */
export type ClientAttestationProvider = (
	aud: `${Did}#atproto_pds`,
	options?: { signal?: AbortSignal },
) => Promise<string | undefined>;

/** produces a notification registration renewed with each credential obtained for `space` */
export type NotifyRegistrationProvider = (
	space: SpaceRef,
	options?: { signal?: AbortSignal },
) => Promise<NotifyRegistration | undefined>;

/** options passed when resolving a space credential */
export interface ResolveSpaceCredentialOptions {
	/** optional abort signal for cancelling the resolution */
	readonly signal?: AbortSignal;
	/** bypass any cached credential and re-authorize with the space authority */
	readonly noCache?: boolean;
}

/** resolves space credentials for a single principal */
export interface SpaceCredentialResolver {
	/**
	 * resolves an active space credential for `space`.
	 *
	 * @param space space ref to authorize
	 * @param options optional abort signal and `noCache` flag
	 * @returns active space credential
	 */
	resolve(space: SpaceRef, options?: ResolveSpaceCredentialOptions): Promise<SpaceCredential>;
	/**
	 * removes a cached credential entry for `space`. when `failed` is provided, only evicts if the cached entry
	 * still matches `failed` and leaves any in-flight refresh running.
	 *
	 * @param space space ref to evict
	 * @param failed optional failed credential for compare-and-evict
	 */
	evict?(space: SpaceRef, failed?: SpaceCredential): void;
}

/** shared exchange configuration for `authorizeSpaceSync` and {@link XrpcSpaceCredentialResolver} */
export interface SpaceCredentialExchangeOptions {
	/** DID document resolver used to locate the space authority's `#atproto_pds` endpoint */
	readonly didResolver: DidDocumentResolver;
	/** delegation token provider; omit for anonymous reads of public-read spaces */
	readonly delegationTokenProvider?: DelegationTokenProvider;
	/** optional client attestation provider for spaces restricted to specific OAuth clients */
	readonly clientAttestationProvider?: ClientAttestationProvider;
	/** optional webhook registration provider renewed with every credential */
	readonly notifyRegistrationProvider?: NotifyRegistrationProvider;
	/** custom `fetch` implementation used for `authorizeSpaceSync` requests */
	readonly fetch?: typeof globalThis.fetch;
}

/** options for {@link authorizeSpaceSync} */
export interface AuthorizeSpaceSyncOptions
	extends SpaceCredentialExchangeOptions, ResolveSpaceCredentialOptions {}

/** options for {@link XrpcSpaceCredentialResolver} */
export interface XrpcSpaceCredentialResolverOptions extends SpaceCredentialExchangeOptions {
	/**
	 * refresh cached credentials when within this many milliseconds of expiration (capped at half the
	 * credential's lifetime)
	 *
	 * @default 60_000
	 */
	readonly leeway?: number;
	/**
	 * maximum number of credentials to retain in memory before evicting expired or oldest entries
	 *
	 * @default 1024
	 */
	readonly maxEntries?: number;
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

/**
 * performs a single uncached `com.atproto.space.authorizeSpaceSync` exchange against the space authority's
 * PDS, retrying once on rejected tokens or authority PDS migration.
 *
 * @param space space ref to authorize
 * @param options resolver, optional token/attestation/notify providers, and call options
 * @returns minted space credential bound to a fresh P-256 keypair
 * @throws {TypeError} if `space` is not a valid space ref
 * @throws {SpaceDeletedError} if the space authority reports that the space was deleted
 * @throws {SpaceAccessDeniedError} if the space authority refuses access
 * @throws {SpaceSuspendedError} if the space authority account is taken down, deactivated, or suspended
 * @throws {SpaceTokenRejectedError} if the authority rejects the delegation or client attestation token
 * @throws {SpaceDelegationError} if `delegationTokenProvider` fails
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

		return {
			token: output.credential,
			space,
			keypair,
			keyId,
			issuedAt: parsedToken.payload.iat * 1000,
			expiresAt: parsedToken.payload.exp * 1000,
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
 * space credential resolver backed by `com.atproto.space.authorizeSpaceSync` with a bounded in-memory cache,
 * in-flight request deduplication, proactive renewal before expiry, and automatic eviction on deletion or
 * access denial. construct one resolver per principal/session.
 */
export class XrpcSpaceCredentialResolver implements SpaceCredentialResolver {
	readonly #config: SpaceCredentialExchangeOptions;
	readonly #leeway: number;
	readonly #maxEntries: number;
	readonly #cached = new Map<SpaceRef, SpaceCredential>();
	readonly #inflight = new Map<SpaceRef, InflightEntry>();

	/**
	 * creates a new XRPC space credential resolver.
	 *
	 * @param options DID resolver, optional token/attestation/notify providers, and cache tuning
	 */
	constructor(options: XrpcSpaceCredentialResolverOptions) {
		this.#config = {
			didResolver: options.didResolver,
			delegationTokenProvider: options.delegationTokenProvider,
			clientAttestationProvider: options.clientAttestationProvider,
			notifyRegistrationProvider: options.notifyRegistrationProvider,
			fetch: options.fetch,
		};
		this.#leeway = options.leeway ?? 60_000;
		this.#maxEntries = options.maxEntries ?? 1024;
	}

	/**
	 * resolves an active space credential for `space`, returning a fresh cached credential when available.
	 *
	 * @param space space ref to authorize
	 * @param options optional abort signal and `noCache` flag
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
	 * removes a cached credential entry for `space`.
	 *
	 * when `failed` is provided, only removes the cached entry if it still matches `failed` and leaves any
	 * in-flight refresh intact. when `failed` is omitted, removes both the cached entry and any in-flight
	 * refresh for `space`.
	 *
	 * @param space space ref to evict
	 * @param failed optional failed credential for compare-and-evict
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
		const effectiveLeeway = Math.min(this.#leeway, Math.max(0, (cred.expiresAt - cred.issuedAt) / 2));
		return now + effectiveLeeway < cred.expiresAt;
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

// #region credential PoP headers

// RFC 9421 PoP headers cover only `authorization` and `atproto-space-audience`, so they can be
// safely reused per (credential, audience) for the lifetime of the credential object.
const popHeaderCache = new WeakMap<SpaceCredential, Map<Did, Promise<Record<string, string>>>>();

/**
 * creates the `Authorization`, `Atproto-Space-Audience`, `Signature-Input`, and `Signature`
 * proof-of-possession headers presenting `credential` to `audience`.
 *
 * because the RFC 9421 signature covers only the credential and audience DID, headers are computed once per
 * `(credential, audience)` pair and cached for the lifetime of `credential`. returns a fresh shallow copy on
 * each call so callers may safely add request-specific headers.
 *
 * @param credential active space credential bound to a P-256 keypair
 * @param audience target DID (repo owner DID, space authority DID, or your service's DID)
 * @returns headers record ready to attach to a request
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
 * creates a {@link DelegationTokenProvider} backed by an authenticated user's PDS `@atcute/client`
 * (`com.atproto.space.getDelegationToken`).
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
 * service account's `#atproto` signing keypair.
 *
 * @param options issuer DID, signing keypair, and optional lifetime in seconds
 * @returns delegation token provider
 */
export const delegationTokenProviderFromKeypair = (options: {
	readonly did: Did;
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
 * @param options OAuth `clientId`, signing `keypair`, optional JWKS `kid`, and optional lifetime
 * @returns client attestation provider
 */
export const clientAttestationProviderFromKeypair = (options: {
	readonly clientId: string;
	readonly keypair: PrivateKey;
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
 * creates a {@link ClientAttestationProvider} backed by an external JWT signer (such as `@atcute/oauth-crypto`
 * with `@atcute/oauth-keyset`, `jose`, or a KMS).
 *
 * @param options OAuth `clientId`, `sign` callback, optional JWKS `kid`, and optional lifetime
 * @returns client attestation provider
 */
export const clientAttestationProviderFromSigner = (options: {
	readonly clientId: string;
	readonly sign: (
		token: UnsignedSpaceToken<'client_attestation'>,
		options?: { signal?: AbortSignal },
	) => string | Promise<string>;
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
