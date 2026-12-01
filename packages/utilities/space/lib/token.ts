import { type DidKeyString, type PrivateKey, verifySigWithDidKey } from '@atcute/crypto';
import { type Did, type SpaceRef, isDid } from '@atcute/lexicons/syntax';
import { fromBase64Url, toBase16, toBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8, randomBytes } from '@atcute/uint8array';

import { type Result, SpaceTokenError } from './errors.ts';

/** JWT `typ` header for space delegation tokens */
export const DELEGATION_TOKEN_TYP = 'atproto-space-delegation+jwt';

/** JWT `typ` header for space credentials */
export const SPACE_CREDENTIAL_TYP = 'atproto-space-credential+jwt';

/** JWT `typ` header for OAuth client attestations */
export const CLIENT_ATTESTATION_TYP = 'atproto-client-attestation+jwt';

/** allowed clock skew in seconds when validating `iat` and `exp` */
export const CLOCK_SKEW_SEC = 5;

/** maximum lifetime in seconds for a space credential (60 minutes) */
export const SPACE_CREDENTIAL_MAX_AGE_SEC = 3600;

const SPACE_TOKEN_SPECS = {
	delegation: {
		typ: DELEGATION_TOKEN_TYP,
		kid: '#atproto',
		expiresInSec: 60,
		requireAud: true,
		requireCnf: false,
	},
	credential: {
		typ: SPACE_CREDENTIAL_TYP,
		kid: '#atproto',
		expiresInSec: 600,
		requireAud: false,
		requireCnf: true,
	},
	clientAttestation: {
		typ: CLIENT_ATTESTATION_TYP,
		kid: undefined,
		expiresInSec: 60,
		requireAud: true,
		requireCnf: false,
	},
} as const;

/** supported AT Protocol space token categories */
export type SpaceTokenType = keyof typeof SPACE_TOKEN_SPECS;

/** JWT `typ` header values for space tokens */
export type SpaceTokenHeaderTyp = (typeof SPACE_TOKEN_SPECS)[SpaceTokenType]['typ'];

/** decoded JWS header for a space token */
export interface SpaceTokenHeader {
	readonly alg: string;
	readonly typ: SpaceTokenHeaderTyp;
	readonly kid?: string;
}

/** decoded JWT claims for a space token */
export type SpaceTokenPayload<T extends SpaceTokenType = SpaceTokenType> = {
	readonly iss: string;
	readonly sub: string;
	readonly aud?: string;
	readonly iat: number;
	readonly exp: number;
	readonly jti: string;
} & ((typeof SPACE_TOKEN_SPECS)[T]['requireCnf'] extends true
	? { readonly cnf: { readonly kid: Did } }
	: { readonly cnf?: { readonly kid: Did } });

/** verified or parsed space token header and payload */
export interface SpaceToken<T extends SpaceTokenType = SpaceTokenType> {
	readonly header: SpaceTokenHeader;
	readonly payload: SpaceTokenPayload<T>;
}

/** parsed space token with its raw signing input and signature bytes */
export interface ParsedSpaceToken<T extends SpaceTokenType = SpaceTokenType> extends SpaceToken<T> {
	readonly signingInput: Uint8Array<ArrayBuffer>;
	readonly signature: Uint8Array<ArrayBuffer>;
}

/** unsigned token header (without `alg`) and payload, ready for an external JWT signer */
export interface UnsignedSpaceToken<T extends SpaceTokenType = SpaceTokenType> {
	readonly header: Omit<SpaceTokenHeader, 'alg'>;
	readonly payload: SpaceTokenPayload<T>;
}

/**
 * formats the audience identifier for a space authority's PDS (`${spaceDid}#atproto_pds`).
 *
 * @param spaceDid space authority DID
 * @returns service audience string
 */
export const spaceHostAud = (spaceDid: Did): `${Did}#atproto_pds` => {
	return `${spaceDid}#atproto_pds`;
};

const jsonToBase64Url = (obj: Record<string, unknown>): string => {
	return toBase64Url(encodeUtf8(JSON.stringify(obj)));
};

const isJsonObject = (value: unknown): value is Record<string, unknown> => {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
};

const decodeJsonPart = (b64: string, part: string): Result<Record<string, unknown>, SpaceTokenError> => {
	try {
		const raw = decodeUtf8From(fromBase64Url(b64));
		const parsed: unknown = JSON.parse(raw);
		if (!isJsonObject(parsed)) {
			return {
				ok: false,
				error: new SpaceTokenError(`could not parse token ${part}: expected object`, 'BadJwt'),
			};
		}
		return { ok: true, value: parsed };
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceTokenError(
				`could not parse token ${part}: ${cause instanceof Error ? cause.message : String(cause)}`,
				'BadJwt',
				{ cause },
			),
		};
	}
};

const newTokenMeta = (expiresInSec: number): { iat: number; exp: number; jti: string } => {
	const iat = Math.floor(Date.now() / 1000);
	return {
		iat,
		exp: iat + expiresInSec,
		jti: toBase16(randomBytes(16)),
	};
};

const signSpaceToken = async (token: UnsignedSpaceToken, keypair: PrivateKey): Promise<string> => {
	const header = { alg: keypair.jwtAlg, ...token.header };
	const signingInput = `${jsonToBase64Url(header)}.${jsonToBase64Url(token.payload)}`;
	const sig = await keypair.sign(encodeUtf8(signingInput));
	return `${signingInput}.${toBase64Url(sig)}`;
};

/**
 * creates a signed space delegation token authorizing an app to request a space credential.
 *
 * @param options issuer DID, target space ref, space host audience, signing keypair, and optional lifetime
 * @returns compact JWS string
 */
export const createDelegationToken = (options: {
	iss: Did;
	sub: SpaceRef;
	aud: string;
	keypair: PrivateKey;
	/**
	 * token lifetime in seconds
	 *
	 * @default 60
	 */
	expiresInSec?: number;
}): Promise<string> => {
	const spec = SPACE_TOKEN_SPECS.delegation;
	const token: UnsignedSpaceToken<'delegation'> = {
		header: { typ: spec.typ, kid: spec.kid },
		payload: {
			iss: options.iss,
			sub: options.sub,
			aud: options.aud,
			...newTokenMeta(options.expiresInSec ?? spec.expiresInSec),
		},
	};
	return signSpaceToken(token, options.keypair);
};

/**
 * creates a signed space credential bound to a holder's P-256 `did:key`.
 *
 * @param options space authority DID, space ref, holder P-256 `keyId`, authority signing keypair, and
 *   optional lifetime
 * @returns compact JWS string
 * @throws {SpaceTokenError} if `expiresInSec` is not in `(0, 3600]`
 */
export const createSpaceCredential = (options: {
	iss: Did;
	sub: SpaceRef;
	keyId: DidKeyString;
	keypair: PrivateKey;
	/**
	 * credential lifetime in seconds (max 3600)
	 *
	 * @default 600
	 */
	expiresInSec?: number;
}): Promise<string> => {
	const spec = SPACE_TOKEN_SPECS.credential;
	const expiresInSec = options.expiresInSec ?? spec.expiresInSec;
	if (!Number.isFinite(expiresInSec) || expiresInSec <= 0 || expiresInSec > SPACE_CREDENTIAL_MAX_AGE_SEC) {
		throw new SpaceTokenError(`invalid space credential lifetime`, 'BadJwt');
	}

	const token: UnsignedSpaceToken<'credential'> = {
		header: { typ: spec.typ, kid: spec.kid },
		payload: {
			iss: options.iss,
			sub: options.sub,
			cnf: { kid: options.keyId },
			...newTokenMeta(expiresInSec),
		},
	};
	return signSpaceToken(token, options.keypair);
};

/** options for building a client attestation token */
export interface ClientAttestationOptions {
	readonly clientId: string;
	readonly aud: string;
	readonly kid?: string;
	/**
	 * attestation lifetime in seconds
	 *
	 * @default 60
	 */
	readonly expiresInSec?: number;
}

/**
 * builds an unsigned client attestation header and payload for signing with an external JWT signer (such as
 * `@atcute/oauth-keyset`).
 *
 * @param options client ID, audience, optional JWKS `kid`, and optional lifetime
 * @returns unsigned header and payload
 */
export const buildClientAttestation = (
	options: ClientAttestationOptions,
): UnsignedSpaceToken<'clientAttestation'> => {
	const spec = SPACE_TOKEN_SPECS.clientAttestation;
	const header: Omit<SpaceTokenHeader, 'alg'> =
		options.kid !== undefined ? { typ: spec.typ, kid: options.kid } : { typ: spec.typ };

	return {
		header,
		payload: {
			iss: options.clientId,
			sub: options.clientId,
			aud: options.aud,
			...newTokenMeta(options.expiresInSec ?? spec.expiresInSec),
		},
	};
};

/**
 * creates a signed OAuth client attestation JWT.
 *
 * @param options client attestation options plus signing `keypair`
 * @returns compact JWS string
 */
export const createClientAttestation = (
	options: ClientAttestationOptions & { keypair: PrivateKey },
): Promise<string> => {
	return signSpaceToken(buildClientAttestation(options), options.keypair);
};

/**
 * parses and structurally validates a compact JWS space token without checking its signature or expiration.
 *
 * @param type expected space token type
 * @param jwt compact JWS string
 * @returns parsed header, payload, signing input, and signature bytes, or a `SpaceTokenError`
 */
export const parseSpaceToken = <T extends SpaceTokenType>(
	type: T,
	jwt: string,
): Result<ParsedSpaceToken<T>, SpaceTokenError> => {
	const spec = SPACE_TOKEN_SPECS[type];
	const parts = jwt.split('.');
	if (parts.length !== 3) {
		return { ok: false, error: new SpaceTokenError(`malformed token: expected 3 parts`, 'BadJwt') };
	}

	const headerB64 = parts[0]!;
	const payloadB64 = parts[1]!;
	const sigB64 = parts[2]!;
	const headerRes = decodeJsonPart(headerB64, 'header');
	if (!headerRes.ok) {
		return headerRes;
	}
	const payloadRes = decodeJsonPart(payloadB64, 'payload');
	if (!payloadRes.ok) {
		return payloadRes;
	}

	const rawHeader = headerRes.value;
	const rawPayload = payloadRes.value;

	if (rawHeader.typ !== spec.typ) {
		return {
			ok: false,
			error: new SpaceTokenError(
				`wrong token type: expected "${spec.typ}", got "${String(rawHeader.typ)}"`,
				'BadJwtType',
			),
		};
	}

	if (typeof rawHeader.alg !== 'string' || !rawHeader.alg) {
		return { ok: false, error: new SpaceTokenError(`missing token "alg"`, 'BadJwt') };
	}

	if (spec.kid !== undefined && rawHeader.kid !== spec.kid) {
		return {
			ok: false,
			error: new SpaceTokenError(
				`wrong token "kid": expected "${spec.kid}", got "${String(rawHeader.kid)}"`,
				'BadJwt',
			),
		};
	}

	if (typeof rawPayload.iss !== 'string' || !rawPayload.iss) {
		return { ok: false, error: new SpaceTokenError(`missing token "iss"`, 'BadJwtIss') };
	}

	if (typeof rawPayload.sub !== 'string' || !rawPayload.sub) {
		return { ok: false, error: new SpaceTokenError(`missing token "sub"`, 'BadJwtSub') };
	}

	if (typeof rawPayload.exp !== 'number' || !Number.isFinite(rawPayload.exp)) {
		return { ok: false, error: new SpaceTokenError(`missing token "exp"`, 'BadJwt') };
	}

	if (spec.requireAud && (typeof rawPayload.aud !== 'string' || !rawPayload.aud)) {
		return { ok: false, error: new SpaceTokenError(`missing token "aud"`, 'BadJwtAudience') };
	}

	let cnf: { readonly kid: Did } | undefined;
	if (isJsonObject(rawPayload.cnf) && typeof rawPayload.cnf.kid === 'string' && isDid(rawPayload.cnf.kid)) {
		cnf = { kid: rawPayload.cnf.kid };
	}
	if (spec.requireCnf && cnf === undefined) {
		return { ok: false, error: new SpaceTokenError(`missing token "cnf.kid"`, 'BadJwtCnf') };
	}

	if (typeof rawPayload.jti !== 'string' || !rawPayload.jti) {
		return { ok: false, error: new SpaceTokenError(`a ${type} token requires a "jti"`, 'BadJwt') };
	}

	const iat = typeof rawPayload.iat === 'number' ? rawPayload.iat : Number.NaN;
	if (
		type === 'credential' &&
		(!Number.isFinite(iat) || rawPayload.exp <= iat || rawPayload.exp - iat > SPACE_CREDENTIAL_MAX_AGE_SEC)
	) {
		return { ok: false, error: new SpaceTokenError(`invalid space credential lifetime`, 'BadJwt') };
	}

	if (type === 'clientAttestation' && rawPayload.iss !== rawPayload.sub) {
		return {
			ok: false,
			error: new SpaceTokenError(
				`client attestation "iss" and "sub" must both be the client_id`,
				'BadJwtIss',
			),
		};
	}

	let signature: Uint8Array<ArrayBuffer>;
	try {
		signature = fromBase64Url(sigB64);
	} catch (cause) {
		return { ok: false, error: new SpaceTokenError(`malformed token signature`, 'BadJwt', { cause }) };
	}

	const header: SpaceTokenHeader = {
		alg: rawHeader.alg,
		typ: spec.typ,
		...(typeof rawHeader.kid === 'string' ? { kid: rawHeader.kid } : undefined),
	};

	const basePayload = {
		iss: rawPayload.iss,
		sub: rawPayload.sub,
		...(typeof rawPayload.aud === 'string' ? { aud: rawPayload.aud } : undefined),
		iat,
		exp: rawPayload.exp,
		jti: rawPayload.jti,
		...(cnf !== undefined ? { cnf } : undefined),
	};

	return {
		ok: true,
		value: {
			header,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `cnf` presence is validated above against `spec.requireCnf`
			payload: basePayload as SpaceTokenPayload<T>,
			signingInput: encodeUtf8(`${headerB64}.${payloadB64}`),
			signature,
		},
	};
};

/** options for verifying a space token */
export interface VerifySpaceTokenOptions {
	/**
	 * resolves the issuer's signing `did:key`; called a second time with `forceRefresh = true` if verification
	 * fails
	 */
	readonly getSigningKey: (iss: string, forceRefresh: boolean) => string | Promise<string>;
	readonly aud?: string;
	readonly sub?: string;
	/** optional maximum token lifetime (`exp - iat`) in seconds, useful for bounding single-use `jti` caches */
	readonly maxAgeSec?: number;
}

const matchesTokenSignature = async (
	didKey: string,
	header: SpaceTokenHeader,
	signingInput: Uint8Array<ArrayBuffer>,
	signature: Uint8Array<ArrayBuffer>,
): Promise<Result<boolean, SpaceTokenError>> => {
	try {
		const valid = await verifySigWithDidKey(didKey, signature, signingInput, { jwtAlg: header.alg });
		return { ok: true, value: valid };
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceTokenError(
				`could not verify token signature: ${cause instanceof Error ? cause.message : String(cause)}`,
				'BadJwtSignature',
				{ cause },
			),
		};
	}
};

/**
 * parses, checks claims/expiration, and cryptographically verifies a space token, retrying once with a
 * freshly resolved signing key on key rotation.
 *
 * @param type expected space token type
 * @param jwt compact JWS string
 * @param options key resolver and optional expected `aud` / `sub`
 * @returns verified header and payload, or a `SpaceTokenError`
 */
export const verifySpaceToken = async <T extends SpaceTokenType>(
	type: T,
	jwt: string,
	options: VerifySpaceTokenOptions,
): Promise<Result<SpaceToken<T>, SpaceTokenError>> => {
	const parsed = parseSpaceToken(type, jwt);
	if (!parsed.ok) {
		return parsed;
	}

	const { header, payload, signingInput, signature } = parsed.value;
	const now = Math.floor(Date.now() / 1000);

	if (type === 'credential' && payload.iat > now + CLOCK_SKEW_SEC) {
		return { ok: false, error: new SpaceTokenError(`space credential issued in the future`, 'BadJwt') };
	}

	if (now - CLOCK_SKEW_SEC >= payload.exp) {
		return { ok: false, error: new SpaceTokenError(`token expired`, 'JwtExpired') };
	}

	if (
		options.maxAgeSec !== undefined &&
		(!Number.isFinite(payload.iat) || payload.exp - payload.iat > options.maxAgeSec)
	) {
		return { ok: false, error: new SpaceTokenError(`token lifetime exceeds maximum`, 'BadJwt') };
	}

	if (options.aud !== undefined && payload.aud !== options.aud) {
		return {
			ok: false,
			error: new SpaceTokenError(`token audience does not match this service`, 'BadJwtAudience'),
		};
	}

	if (options.sub !== undefined && payload.sub !== options.sub) {
		return {
			ok: false,
			error: new SpaceTokenError(`token subject does not match the requested space`, 'BadJwtSub'),
		};
	}

	const didKey = await options.getSigningKey(payload.iss, false);
	const firstCheck = await matchesTokenSignature(didKey, header, signingInput, signature);
	if (!firstCheck.ok) {
		return firstCheck;
	}
	if (firstCheck.value) {
		return { ok: true, value: { header, payload } };
	}

	// the signing key may have rotated since the cached one was fetched
	const freshDidKey = await options.getSigningKey(payload.iss, true);
	if (freshDidKey !== didKey) {
		const retryCheck = await matchesTokenSignature(freshDidKey, header, signingInput, signature);
		if (!retryCheck.ok) {
			return retryCheck;
		}
		if (retryCheck.value) {
			return { ok: true, value: { header, payload } };
		}
	}

	return { ok: false, error: new SpaceTokenError(`invalid token signature`, 'BadJwtSignature') };
};
