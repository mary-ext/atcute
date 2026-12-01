import type { ComAtprotoSpaceAuthorizeSpaceSync } from '@atcute/atproto';
import { Client, ok, simpleFetchHandler } from '@atcute/client';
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
import { createClientAttestation, parseSpaceToken, spaceHostAud } from '@atcute/space/token';

import { SpaceDelegationSpentError, SpaceHostResolutionError } from './errors.ts';

/** a minted space credential paired with the P-256 key it is bound to */
export interface SpaceCredential {
	readonly token: string;
	readonly space: SpaceRef;
	readonly keypair: P256PrivateKey;
	readonly keyId: DidKeyString;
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

			const keyId = await keypair.exportPublicKey('did');
			const hostClient = new Client({ handler: simpleFetchHandler({ service: pds, fetch: fetchImpl }) });

			const input: ComAtprotoSpaceAuthorizeSpaceSync.$input = {
				space,
				credentialKey: keyId,
				...(delegationToken !== undefined ? { delegationToken } : undefined),
				...(clientAttestation !== undefined ? { clientAttestation } : undefined),
				...(notify !== undefined ? { notify } : undefined),
			};

			const output = await ok(
				hostClient.post('com.atproto.space.authorizeSpaceSync', {
					signal,
					input,
				}),
			);

			const parsedToken = parseSpaceToken('credential', output.credential);
			if (!parsedToken.ok) {
				throw parsedToken.error;
			}

			return {
				token: output.credential,
				space,
				keypair,
				keyId,
				expiresAt: parsedToken.value.payload.exp * 1000,
				...(output.spaceRev !== undefined ? { spaceRev: output.spaceRev } : undefined),
			};
		},
	};
};

/** options for {@link cacheSpaceCredentialProvider} */
export interface CacheSpaceCredentialProviderOptions {
	/**
	 * refresh cached credentials when within this many milliseconds of expiration
	 *
	 * @default 15_000
	 */
	readonly leewayMs?: number;
}

/**
 * wraps a {@link SpaceCredentialProvider} with an in-memory cache keyed by `SpaceRef`, in-flight request
 * deduplication, and proactive refresh before expiration.
 *
 * @param provider underlying credential provider
 * @param options optional cache tuning (`leewayMs`)
 * @returns cached space credential provider
 */
export const cacheSpaceCredentialProvider = (
	provider: SpaceCredentialProvider,
	options?: CacheSpaceCredentialProviderOptions,
): SpaceCredentialProvider => {
	const leewayMs = options?.leewayMs ?? 15_000;
	const cached = new Map<SpaceRef, SpaceCredential>();
	const inflight = new Map<SpaceRef, Promise<SpaceCredential>>();

	const isFresh = (cred: SpaceCredential): boolean => {
		return Date.now() + leewayMs < cred.expiresAt;
	};

	return {
		getCredential(space, callOptions) {
			const forceRefresh = callOptions?.forceRefresh === true;
			if (!forceRefresh) {
				const existing = cached.get(space);
				if (existing !== undefined && isFresh(existing)) {
					return Promise.resolve(existing);
				}

				const pending = inflight.get(space);
				if (pending !== undefined) {
					return pending;
				}
			}

			const promise = provider.getCredential(space, callOptions).then(
				(cred) => {
					cached.set(space, cred);
					if (inflight.get(space) === promise) {
						inflight.delete(space);
					}
					return cred;
				},
				(err) => {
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
			provider.invalidate?.(space);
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
 * creates a single-use {@link DelegationTokenProvider} from a pre-fetched delegation token. throws
 * {@link SpaceDelegationSpentError} if a second exchange is attempted.
 *
 * @param token pre-fetched delegation token JWT
 * @returns single-use delegation token provider
 */
export const onceDelegationTokenProvider = (token: string): DelegationTokenProvider => {
	let spent = false;
	return async () => {
		if (spent) {
			throw new SpaceDelegationSpentError(`delegation token has already been spent`);
		}
		spent = true;
		return token;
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
