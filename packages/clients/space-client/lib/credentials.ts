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
	isSpaceRef,
	parseSpaceRef,
} from '@atcute/lexicons/syntax';
import { SpaceTokenError } from '@atcute/space';
import {
	type UnsignedSpaceToken,
	buildClientAttestation,
	createClientAttestation,
	createDelegationToken,
	parseSpaceToken,
	spaceHostAud,
} from '@atcute/space/token';

import { SpaceHostResolutionError } from './errors.ts';
import { assertValidPdsUrl } from './internal/pds.ts';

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

/** options passed when requesting a space credential */
export interface GetSpaceCredentialOptions {
	readonly signal?: AbortSignal;
	readonly forceRefresh?: boolean;
}

/** obtains (and optionally caches) space credentials for a `SpaceReader` */
export interface SpaceCredentialProvider {
	getCredential(space: SpaceRef, options?: GetSpaceCredentialOptions): Promise<SpaceCredential>;
	invalidate?(space: SpaceRef): void;
	clear?(): void;
}

/** options for {@link createSpaceCredentialProvider} */
export interface CreateSpaceCredentialProviderOptions {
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

/**
 * creates an uncached {@link SpaceCredentialProvider} that exchanges delegation/attestation tokens at the
 * space authority's PDS via `com.atproto.space.authorizeSpaceSync`.
 *
 * @param options resolver, optional token/attestation/notify providers, and optional custom `fetch`
 * @returns uncached space credential provider
 */
export const createSpaceCredentialProvider = (
	options: CreateSpaceCredentialProviderOptions,
): SpaceCredentialProvider => {
	const {
		didResolver,
		delegationTokenProvider,
		clientAttestationProvider,
		notifyRegistrationProvider,
		fetch: fetchImpl = globalThis.fetch,
	} = options;

	return {
		async getCredential(space, callOptions) {
			if (!isSpaceRef(space)) {
				throw new TypeError(`invalid space ref: ${space}`);
			}

			const { spaceDid } = parseSpaceRef(space);
			const signal = callOptions?.signal;

			const [doc, delegationToken, clientAttestation, notify, keypair] = await Promise.all([
				didResolver.resolve(spaceDid, { signal, noCache: callOptions?.forceRefresh }),
				delegationTokenProvider?.(space, { signal }),
				clientAttestationProvider?.(spaceHostAud(spaceDid), { signal }),
				notifyRegistrationProvider?.(space, { signal }),
				P256PrivateKeyExportable.createKeypair(),
			]);

			signal?.throwIfAborted();

			const pds = getPdsEndpoint(doc);
			if (!pds) {
				throw new SpaceHostResolutionError(`DID document for ${spaceDid} has no #atproto_pds endpoint`);
			}
			assertValidPdsUrl(pds, spaceDid);

			const keyId = await keypair.exportPublicKey('did');
			const hostClient = new Client({ handler: simpleFetchHandler({ service: pds, fetch: fetchImpl }) });

			const input: ComAtprotoSpaceAuthorizeSpaceSync.$input = {
				space,
				credentialKey: keyId,
				delegationToken,
				clientAttestation,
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
		},
	};
};

/** options for {@link cacheSpaceCredentialProvider} */
export interface CacheSpaceCredentialProviderOptions {
	/**
	 * refresh cached credentials when within this many milliseconds of expiration (capped at half the
	 * credential's lifetime)
	 *
	 * @default 15_000
	 */
	readonly leewayMs?: number;
	/**
	 * maximum number of credentials to retain in memory before evicting expired or oldest entries
	 *
	 * @default 1024
	 */
	readonly maxEntries?: number;
}

/**
 * wraps a {@link SpaceCredentialProvider} with a bounded in-memory cache keyed by `SpaceRef`, in-flight
 * request deduplication, proactive refresh before expiration, and `clear()` for session switches.
 *
 * @param provider underlying credential provider
 * @param options optional cache tuning (`leewayMs`, `maxEntries`)
 * @returns cached space credential provider
 */
export const cacheSpaceCredentialProvider = (
	provider: SpaceCredentialProvider,
	options?: CacheSpaceCredentialProviderOptions,
): SpaceCredentialProvider => {
	const leewayMs = options?.leewayMs ?? 15_000;
	const maxEntries = options?.maxEntries ?? 1024;
	const cached = new Map<SpaceRef, SpaceCredential>();
	const inflight = new Map<SpaceRef, Promise<SpaceCredential>>();
	let generation = 0;

	const isFresh = (cred: SpaceCredential, now: number): boolean => {
		const effectiveLeeway = Math.min(leewayMs, Math.max(0, (cred.expiresAt - cred.issuedAt) / 2));
		return now + effectiveLeeway < cred.expiresAt;
	};

	const prune = (now: number): void => {
		for (const [key, cred] of cached) {
			if (!isFresh(cred, now)) {
				cached.delete(key);
			}
		}

		while (cached.size > maxEntries) {
			const oldest = cached.keys().next();
			if (oldest.done) {
				break;
			}
			cached.delete(oldest.value);
		}
	};

	return {
		getCredential(space, callOptions) {
			const forceRefresh = callOptions?.forceRefresh === true;
			if (!forceRefresh) {
				const existing = cached.get(space);
				if (existing !== undefined) {
					if (isFresh(existing, Date.now())) {
						return Promise.resolve(existing);
					}
					cached.delete(space);
				}

				const pending = inflight.get(space);
				if (pending !== undefined) {
					return pending;
				}
			}

			const gen = generation;
			const promise = provider.getCredential(space, callOptions).then(
				(cred) => {
					if (gen === generation && inflight.get(space) === promise) {
						inflight.delete(space);
						cached.delete(space);
						cached.set(space, cred);
						if (cached.size > maxEntries) {
							prune(Date.now());
						}
					}
					return cred;
				},
				(err) => {
					if (err instanceof ClientResponseError && err.error === 'SpaceDeleted') {
						cached.delete(space);
					}
					if (inflight.get(space) === promise) {
						inflight.delete(space);
					}
					throw err;
				},
			);

			inflight.set(space, promise);
			return promise;
		},

		invalidate(space) {
			cached.delete(space);
			inflight.delete(space);
			provider.invalidate?.(space);
		},

		clear() {
			generation++;
			cached.clear();
			inflight.clear();
			provider.clear?.();
		},
	};
};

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
	readonly expiresInSec?: number;
}): DelegationTokenProvider => {
	return (space) => {
		const { spaceDid } = parseSpaceRef(space);
		return createDelegationToken({
			iss: options.did,
			sub: space,
			aud: spaceHostAud(spaceDid),
			keypair: options.keypair,
			expiresInSec: options.expiresInSec,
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
	readonly expiresInSec?: number;
}): ClientAttestationProvider => {
	return (aud) => {
		return createClientAttestation({
			clientId: options.clientId,
			aud,
			keypair: options.keypair,
			kid: options.kid,
			expiresInSec: options.expiresInSec,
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
		token: UnsignedSpaceToken<'clientAttestation'>,
		options?: { signal?: AbortSignal },
	) => string | Promise<string>;
	readonly kid?: string;
	readonly expiresInSec?: number;
}): ClientAttestationProvider => {
	return async (aud, callOptions) => {
		const unsigned = buildClientAttestation({
			clientId: options.clientId,
			aud,
			kid: options.kid,
			expiresInSec: options.expiresInSec,
		});
		return options.sign(unsigned, callOptions);
	};
};
