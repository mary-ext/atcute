import type { DidKeyString } from '@atcute/crypto';
import { type Did, type SpaceRef, isDid, isSpaceRef, parseSpaceRef } from '@atcute/lexicons/syntax';

import {
	SpaceCredentialError,
	type SpaceCredentialErrorCode,
	SpaceSignatureError,
	SpaceTokenError,
	type SpaceTokenErrorCode,
} from './errors.ts';
import { type HttpHeadersLike, getHeader } from './internal/headers.ts';
import { type SpaceSigningKey, verifyTokenSignatureWithRetry } from './internal/token-sig.ts';
import {
	SPACE_AUDIENCE_HEADER,
	isP256DidKey,
	parseSpaceCredentialAuth,
	verifyCredentialPopHeaders,
} from './mac.ts';
import { CLOCK_SKEW_SEC, type ParsedSpaceToken, parseSpaceToken } from './token.ts';

export type { HttpHeadersLike, SpaceSigningKey };

/** options for {@link verifySpaceCredential} */
export interface VerifySpaceCredentialOptions {
	/**
	 * expected `Atproto-Space-Audience` DID for this request. pass `null` to skip audience validation and check
	 * `result.audience` yourself (for example in generic middleware before route parameters are parsed).
	 */
	readonly audience: Did | null;
	/** optional expected space ref; if provided, the credential's `sub` must exact-match it */
	readonly space?: SpaceRef;
	/**
	 * resolves the space authority's `#atproto` signing key (`did:key` string or parsed `@atcute/crypto`
	 * `FoundPublicKey`); called a second time with `forceRefresh = true` if signature verification fails
	 */
	readonly getSigningKey: (iss: Did, forceRefresh: boolean) => SpaceSigningKey | Promise<SpaceSigningKey>;
}

/** verified claims and request bindings from a space credential request */
export interface VerifiedSpaceCredential {
	/** space ref from the credential's `sub` claim */
	readonly space: SpaceRef;
	/** space authority DID from `iss` (guaranteed to match `space`'s authority) */
	readonly authority: Did;
	/** signed `Atproto-Space-Audience` DID from the request */
	readonly audience: Did;
	/** unique credential identifier (`jti`), used for revocation lookups */
	readonly jti: string;
	/** bound P-256 `did:key` (`cnf.kid`) that signed the request */
	readonly keyId: DidKeyString;
	/** issuance timestamp in milliseconds since Unix epoch */
	readonly issuedAt: number;
	/** expiration timestamp in milliseconds since Unix epoch */
	readonly expiresAt: number;
}

const toCredentialErrorCode = (code: SpaceTokenErrorCode): SpaceCredentialErrorCode => {
	return code === 'BadJwtAudience' ? 'BadJwt' : code;
};

/**
 * verifies an incoming HTTP request authenticated with `Authorization: Atproto-Space-Credential`, checking
 * the credential JWT, authority binding, `Atproto-Space-Audience`, and RFC 9421 proof-of-possession
 * signature.
 *
 * all local checks (header syntax, expiration, authority binding, RFC 9421 PoP, and optional `audience` /
 * `space` checks) run before `getSigningKey` is called, so unauthenticated requests cannot trigger signing
 * key lookups. callers that honor `com.atproto.space.notifyCredentialsRevoked` should check revocation for
 * `(result.space, result.jti)` after this function resolves.
 *
 * @param headers incoming request headers
 * @param options expected audience DID (or `null`), optional expected space ref, and signing key resolver
 * @returns verified space credential claims and request bindings
 * @throws {TypeError} if `options.audience` is non-null and not a valid DID, or `options.space` is not a
 *   valid space ref
 * @throws {SpaceCredentialError} if the credential, audience, or proof-of-possession signature is missing or
 *   invalid
 */
export const verifySpaceCredential = async (
	headers: HttpHeadersLike,
	options: VerifySpaceCredentialOptions,
): Promise<VerifiedSpaceCredential> => {
	if (options.audience !== null && !isDid(options.audience)) {
		throw new TypeError(`invalid audience DID: ${options.audience}`);
	}

	if (options.space !== undefined && !isSpaceRef(options.space)) {
		throw new TypeError(`invalid space ref: ${options.space}`);
	}

	const authorization = getHeader(headers, 'authorization');
	const jwt = typeof authorization === 'string' ? parseSpaceCredentialAuth(authorization) : undefined;
	if (!jwt) {
		throw new SpaceCredentialError(`missing space credential`, 'MissingJwt');
	}

	let parsed: ParsedSpaceToken<'credential'>;
	try {
		parsed = parseSpaceToken('credential', jwt);
	} catch (err) {
		if (err instanceof SpaceTokenError) {
			throw new SpaceCredentialError(err.message, toCredentialErrorCode(err.code), { cause: err });
		}
		throw err;
	}

	const { header, payload, signingInput, signature } = parsed;
	const now = Math.floor(Date.now() / 1000);

	if (payload.iat > now + CLOCK_SKEW_SEC) {
		throw new SpaceCredentialError(`space credential issued in the future`, 'BadJwt');
	}

	if (now - CLOCK_SKEW_SEC >= payload.exp) {
		throw new SpaceCredentialError(`token expired`, 'JwtExpired');
	}

	if (!isSpaceRef(payload.sub)) {
		throw new SpaceCredentialError(
			`space credential subject is not a space ref: ${payload.sub}`,
			'BadJwtSub',
		);
	}

	const { spaceDid } = parseSpaceRef(payload.sub);
	if (payload.iss !== spaceDid) {
		throw new SpaceCredentialError(`space credential issuer is not the space authority`, 'BadJwtIss');
	}

	const rawAudience = getHeader(headers, SPACE_AUDIENCE_HEADER);
	if (typeof rawAudience !== 'string' || !isDid(rawAudience)) {
		throw new SpaceCredentialError(`missing or invalid space audience DID`, 'BadSpaceSignature');
	}

	const keyId = payload.cnf.kid;
	if (!isP256DidKey(keyId)) {
		throw new SpaceCredentialError(`signature key must be a P-256 did:key`, 'BadSpaceSignature');
	}

	try {
		await verifyCredentialPopHeaders(headers, keyId);
	} catch (err) {
		if (err instanceof SpaceSignatureError) {
			throw new SpaceCredentialError(err.message, 'BadSpaceSignature', { cause: err });
		}
		throw err;
	}

	if (options.audience !== null && rawAudience !== options.audience) {
		throw new SpaceCredentialError(`space audience does not match the request`, 'BadSpaceAudience');
	}

	if (options.space !== undefined && payload.sub !== options.space) {
		throw new SpaceCredentialError(`credential is not scoped to this space`, 'InvalidCredential');
	}

	try {
		await verifyTokenSignatureWithRetry(spaceDid, header.alg, signingInput, signature, options.getSigningKey);
	} catch (err) {
		if (err instanceof SpaceTokenError) {
			throw new SpaceCredentialError(err.message, toCredentialErrorCode(err.code), { cause: err });
		}
		throw err;
	}

	return {
		space: payload.sub,
		authority: spaceDid,
		audience: rawAudience,
		jti: payload.jti,
		keyId,
		issuedAt: payload.iat * 1000,
		expiresAt: payload.exp * 1000,
	};
};
