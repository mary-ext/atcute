import { type FoundPublicKey, getPublicKeyFromDidController } from '@atcute/crypto';
import { type DidDocument, getAtprotoVerificationMaterial } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import { type Did, type SpaceRef, isDid, isSpaceRef } from '@atcute/lexicons/syntax';
import { SpaceCredentialError, type SpaceCredentialErrorCode } from '@atcute/space';
import { type VerifiedSpaceCredential, verifySpaceCredential } from '@atcute/space/credential';
import type { HttpHeadersLike } from '@atcute/space/mac';

export type { HttpHeadersLike, SpaceCredentialErrorCode, VerifiedSpaceCredential };

/** machine-readable failure codes returned by {@link SpaceCredentialVerifier.verify} */
export type SpaceCredentialVerifyErrorCode = SpaceCredentialErrorCode | 'DidResolutionFailed';

/** result returned by {@link SpaceCredentialVerifier.verify} */
export type SpaceCredentialVerifyResult =
	| { readonly ok: true; readonly value: VerifiedSpaceCredential }
	| { readonly ok: false; readonly error: SpaceCredentialVerifyErrorCode; readonly message: string };

/** options for constructing a {@link SpaceCredentialVerifier} */
export interface SpaceCredentialVerifierOptions {
	/** DID document resolver used to resolve the space authority's `#atproto` signing key */
	readonly didResolver: DidDocumentResolver;
	/**
	 * default expected `Atproto-Space-Audience` DID for verified requests (for example, your service's DID).
	 * pass `null` when the expected audience varies per request and either override `audience` on each
	 * {@link SpaceCredentialVerifier.verify} call or check `result.value.audience` yourself.
	 */
	readonly audience: Did | null;
	/**
	 * timeout in milliseconds for each authority DID resolution. pass `null` to disable.
	 *
	 * @default 5_000
	 */
	readonly didResolveTimeout?: number | null;
}

/** per-request options for {@link SpaceCredentialVerifier.verify} */
export interface VerifySpaceCredentialCallOptions {
	/** expected space ref; if provided, the credential's `sub` must exact-match it */
	readonly space?: SpaceRef;
	/** override the verifier's default `audience` for this request (pass `null` to skip audience validation) */
	readonly audience?: Did | null;
	/** optional abort signal forwarded to authority DID resolution */
	readonly signal?: AbortSignal;
}

class DidResolutionFailure extends Error {
	constructor(authority: Did, options?: ErrorOptions) {
		super(`failed to retrieve DID document for ${authority}`, options);
	}
}

const extractAtprotoKey = (doc: DidDocument): FoundPublicKey | undefined => {
	const material = getAtprotoVerificationMaterial(doc);
	if (!material) {
		return undefined;
	}

	try {
		return getPublicKeyFromDidController(material);
	} catch {
		return undefined;
	}
};

/**
 * framework-agnostic verifier for incoming HTTP requests authenticated with `Authorization:
 * Atproto-Space-Credential`, resolving each space authority's `#atproto` signing key via a
 * {@link DidDocumentResolver}.
 *
 * returns a discriminated {@link SpaceCredentialVerifyResult} without owning HTTP routing or status codes;
 * only programmer errors (`TypeError`) and caller-initiated aborts (`signal`) throw.
 */
export class SpaceCredentialVerifier {
	readonly #didResolver: DidDocumentResolver;
	readonly #audience: Did | null;
	readonly #didResolveTimeout: number | null;

	/**
	 * creates a new `SpaceCredentialVerifier`.
	 *
	 * @param options DID resolver, default expected audience DID (or `null`), and optional resolution timeout
	 * @throws {TypeError} if `options.audience` is non-null and not a valid DID
	 * @throws {RangeError} if `options.didResolveTimeout` is not a positive finite number or `null`
	 */
	constructor(options: SpaceCredentialVerifierOptions) {
		if (options.audience !== null && !isDid(options.audience)) {
			throw new TypeError(`invalid audience DID: ${options.audience}`);
		}

		const timeout = options.didResolveTimeout !== undefined ? options.didResolveTimeout : 5_000;
		if (timeout !== null && (!Number.isFinite(timeout) || timeout <= 0)) {
			throw new RangeError(`didResolveTimeout must be a positive finite number or null`);
		}

		this.#didResolver = options.didResolver;
		this.#audience = options.audience;
		this.#didResolveTimeout = timeout;
	}

	/**
	 * verifies an incoming space credential request's JWT, authority binding, `Atproto-Space-Audience`, and RFC
	 * 9421 proof-of-possession signature.
	 *
	 * @param headers incoming request headers
	 * @param options optional expected space ref, per-request audience override, and abort signal
	 * @returns verified credential claims on success, or a typed failure result
	 * @throws {TypeError} if `options.audience` is non-null and not a valid DID, or `options.space` is not a
	 *   valid space ref
	 */
	async verify(
		headers: HttpHeadersLike,
		options?: VerifySpaceCredentialCallOptions,
	): Promise<SpaceCredentialVerifyResult> {
		const audience = options?.audience !== undefined ? options.audience : this.#audience;
		if (audience !== null && !isDid(audience)) {
			throw new TypeError(`invalid audience DID: ${audience}`);
		}

		const space = options?.space;
		if (space !== undefined && !isSpaceRef(space)) {
			throw new TypeError(`invalid space ref: ${space}`);
		}

		const signal = options?.signal;
		signal?.throwIfAborted();

		let refreshedKey: FoundPublicKey | undefined;
		const getSigningKey = async (authority: Did, forceRefresh: boolean): Promise<FoundPublicKey> => {
			if (forceRefresh && refreshedKey !== undefined) {
				return refreshedKey;
			}

			const doc = await this.#resolveDocument(authority, forceRefresh, signal);
			const key = extractAtprotoKey(doc);
			if (key !== undefined) {
				if (forceRefresh) {
					refreshedKey = key;
				}
				return key;
			}

			if (!forceRefresh) {
				const freshDoc = await this.#resolveDocument(authority, true, signal);
				const freshKey = extractAtprotoKey(freshDoc);
				if (freshKey !== undefined) {
					refreshedKey = freshKey;
					return freshKey;
				}
			}

			throw new SpaceCredentialError(
				`${authority} does not have valid #atproto verification material`,
				'BadJwtIss',
			);
		};

		try {
			const value = await verifySpaceCredential(headers, {
				audience,
				space,
				getSigningKey,
			});

			return { ok: true, value };
		} catch (err) {
			if (signal?.aborted) {
				throw signal.reason;
			}

			if (err instanceof SpaceCredentialError) {
				return { ok: false, error: err.code, message: err.message };
			}

			if (err instanceof DidResolutionFailure) {
				return { ok: false, error: 'DidResolutionFailed', message: err.message };
			}

			throw err;
		}
	}

	async #resolveDocument(authority: Did, noCache: boolean, signal?: AbortSignal): Promise<DidDocument> {
		signal?.throwIfAborted();

		let resolveSignal: AbortSignal | undefined = signal;
		if (this.#didResolveTimeout !== null) {
			const timeoutSignal = AbortSignal.timeout(this.#didResolveTimeout);
			resolveSignal = signal !== undefined ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		}

		try {
			return await this.#didResolver.resolve(authority, { noCache, signal: resolveSignal });
		} catch (cause) {
			if (signal?.aborted) {
				throw signal.reason;
			}
			throw new DidResolutionFailure(authority, { cause });
		}
	}
}
