import type { DidKeyString, PrivateKey } from '@atcute/crypto';
import { type Did, type SpaceRef, isDid } from '@atcute/lexicons/syntax';
import { fromBase64Url, toBase16, toBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8, randomBytes } from '@atcute/uint8array';

import { SpaceTokenError } from './errors.ts';
import { type SpaceSigningKey, verifyTokenSignatureWithRetry } from './internal/token-sig.ts';

export type { SpaceSigningKey };

/** JWT `typ` for delegation tokens */
export const DELEGATION_TOKEN_TYP = 'atproto-space-delegation+jwt';

/** JWT `typ` for space credentials */
export const SPACE_CREDENTIAL_TYP = 'atproto-space-credential+jwt';

/** JWT `typ` for client attestations */
export const CLIENT_ATTESTATION_TYP = 'atproto-client-attestation+jwt';

/** allowed clock skew in seconds for `iat` and `exp` */
export const CLOCK_SKEW_SEC = 5;

/** maximum space credential lifetime in seconds (60 minutes) */
export const SPACE_CREDENTIAL_MAX_AGE_SEC = 3600;

const SPACE_TOKEN_SPECS = {
	delegation: {
		typ: DELEGATION_TOKEN_TYP,
		kid: '#atproto',
		expiresIn: 60,
		requireAud: true,
		requireCnf: false,
	},
	credential: {
		typ: SPACE_CREDENTIAL_TYP,
		kid: '#atproto',
		expiresIn: 600,
		requireAud: false,
		requireCnf: true,
	},
	client_attestation: {
		typ: CLIENT_ATTESTATION_TYP,
		kid: undefined,
		expiresIn: 60,
		requireAud: true,
		requireCnf: false,
	},
} as const;

/** space token type */
export type SpaceTokenType = keyof typeof SPACE_TOKEN_SPECS;

/** JWT `typ` header values for space tokens */
export type SpaceTokenHeaderTyp = (typeof SPACE_TOKEN_SPECS)[SpaceTokenType]['typ'];

/** decoded JWS header for a space token */
export interface SpaceTokenHeader {
	/** signing algorithm */
	readonly alg: string;
	/** token type */
	readonly typ: SpaceTokenHeaderTyp;
	/** key ID */
	readonly kid?: string;
}

/** decoded JWT claims for a space token */
export type SpaceTokenPayload<T extends SpaceTokenType = SpaceTokenType> = {
	/** issuer */
	readonly iss: string;
	/** subject */
	readonly sub: string;
	/** audience */
	readonly aud?: string;
	/** issued-at timestamp in seconds */
	readonly iat: number;
	/** expiration timestamp in seconds */
	readonly exp: number;
	/** token ID */
	readonly jti: string;
} & ((typeof SPACE_TOKEN_SPECS)[T]['requireCnf'] extends true
	? {
			/** bound confirmation key */
			readonly cnf: { readonly kid: Did };
		}
	: {
			/** bound confirmation key */
			readonly cnf?: { readonly kid: Did };
		});

/** space token header and payload */
export interface SpaceToken<T extends SpaceTokenType = SpaceTokenType> {
	/** JWS header */
	readonly header: SpaceTokenHeader;
	/** JWT claims */
	readonly payload: SpaceTokenPayload<T>;
}

/** parsed space token with raw signing input and signature */
export interface ParsedSpaceToken<T extends SpaceTokenType = SpaceTokenType> extends SpaceToken<T> {
	/** ASCII signing input bytes */
	readonly signingInput: Uint8Array<ArrayBuffer>;
	/** raw signature bytes */
	readonly signature: Uint8Array<ArrayBuffer>;
}

/** unsigned token header and payload for an external JWT signer */
export interface UnsignedSpaceToken<T extends SpaceTokenType = SpaceTokenType> {
	/** JWS header without `alg` */
	readonly header: Omit<SpaceTokenHeader, 'alg'>;
	/** JWT claims */
	readonly payload: SpaceTokenPayload<T>;
}

/**
 * formats a space authority's PDS audience (`${spaceDid}#atproto_pds`)
 *
 * @param spaceDid space authority DID
 * @returns service audience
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

const decodeJsonPart = (b64: string, part: string): Record<string, unknown> => {
	let parsed: unknown;
	try {
		const raw = decodeUtf8From(fromBase64Url(b64));
		parsed = JSON.parse(raw);
	} catch (cause) {
		throw new SpaceTokenError(
			`could not parse token ${part}: ${cause instanceof Error ? cause.message : String(cause)}`,
			'BadJwt',
			{ cause },
		);
	}

	if (!isJsonObject(parsed)) {
		throw new SpaceTokenError(`could not parse token ${part}: expected object`, 'BadJwt');
	}

	return parsed;
};

const newTokenMeta = (expiresIn: number): { iat: number; exp: number; jti: string } => {
	const iat = Math.floor(Date.now() / 1000);
	return {
		iat,
		exp: iat + expiresIn,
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
 * creates a signed delegation token
 *
 * @param options token options
 * @returns compact JWS
 */
export const createDelegationToken = (options: {
	/** issuer DID */
	iss: Did;
	/** target space ref */
	sub: SpaceRef;
	/** space host audience */
	aud: string;
	/** signing keypair */
	keypair: PrivateKey;
	/**
	 * token lifetime in seconds
	 *
	 * @default 60
	 */
	expiresIn?: number;
}): Promise<string> => {
	const spec = SPACE_TOKEN_SPECS.delegation;
	const token: UnsignedSpaceToken<'delegation'> = {
		header: { typ: spec.typ, kid: spec.kid },
		payload: {
			iss: options.iss,
			sub: options.sub,
			aud: options.aud,
			...newTokenMeta(options.expiresIn ?? spec.expiresIn),
		},
	};
	return signSpaceToken(token, options.keypair);
};

/**
 * creates a signed space credential
 *
 * @param options credential options
 * @returns compact JWS
 * @throws {SpaceTokenError} if `expiresIn` is not in `(0, 3600]`
 */
export const createSpaceCredential = (options: {
	/** space authority DID */
	iss: Did;
	/** space ref */
	sub: SpaceRef;
	/** holder P-256 `did:key` */
	keyId: DidKeyString;
	/** authority signing keypair */
	keypair: PrivateKey;
	/**
	 * credential lifetime in seconds (max 3600)
	 *
	 * @default 600
	 */
	expiresIn?: number;
}): Promise<string> => {
	const spec = SPACE_TOKEN_SPECS.credential;
	const expiresIn = options.expiresIn ?? spec.expiresIn;
	if (!Number.isFinite(expiresIn) || expiresIn <= 0 || expiresIn > SPACE_CREDENTIAL_MAX_AGE_SEC) {
		throw new SpaceTokenError(`invalid space credential lifetime`, 'BadJwt');
	}

	const token: UnsignedSpaceToken<'credential'> = {
		header: { typ: spec.typ, kid: spec.kid },
		payload: {
			iss: options.iss,
			sub: options.sub,
			cnf: { kid: options.keyId },
			...newTokenMeta(expiresIn),
		},
	};
	return signSpaceToken(token, options.keypair);
};

/** options for {@link buildClientAttestation} and {@link createClientAttestation} */
export interface ClientAttestationOptions {
	/** OAuth client ID */
	readonly clientId: string;
	/** target space host audience */
	readonly aud: string;
	/** key ID in the client's JWKS */
	readonly kid?: string;
	/**
	 * attestation lifetime in seconds
	 *
	 * @default 60
	 */
	readonly expiresIn?: number;
}

/**
 * builds an unsigned client attestation for an external JWT signer
 *
 * @param options attestation options
 * @returns unsigned token header and payload
 */
export const buildClientAttestation = (
	options: ClientAttestationOptions,
): UnsignedSpaceToken<'client_attestation'> => {
	const spec = SPACE_TOKEN_SPECS.client_attestation;
	const header: Omit<SpaceTokenHeader, 'alg'> =
		options.kid !== undefined ? { typ: spec.typ, kid: options.kid } : { typ: spec.typ };

	return {
		header,
		payload: {
			iss: options.clientId,
			sub: options.clientId,
			aud: options.aud,
			...newTokenMeta(options.expiresIn ?? spec.expiresIn),
		},
	};
};

/**
 * creates a signed client attestation
 *
 * @param options attestation options and signing keypair
 * @returns compact JWS
 */
export const createClientAttestation = (
	options: ClientAttestationOptions & {
		/** client signing keypair */
		keypair: PrivateKey;
	},
): Promise<string> => {
	return signSpaceToken(buildClientAttestation(options), options.keypair);
};

/**
 * parses and structurally validates a space token without checking its signature or expiration
 *
 * @param type expected token type
 * @param jwt compact JWS
 * @returns parsed token
 * @throws {SpaceTokenError} if the JWT is malformed or invalid
 */
export const parseSpaceToken = <T extends SpaceTokenType>(type: T, jwt: string): ParsedSpaceToken<T> => {
	const spec = SPACE_TOKEN_SPECS[type];
	const parts = jwt.split('.');
	if (parts.length !== 3) {
		throw new SpaceTokenError(`malformed token: expected 3 parts`, 'BadJwt');
	}

	const headerB64 = parts[0]!;
	const payloadB64 = parts[1]!;
	const sigB64 = parts[2]!;
	const rawHeader = decodeJsonPart(headerB64, 'header');
	const rawPayload = decodeJsonPart(payloadB64, 'payload');

	if (rawHeader.typ !== spec.typ) {
		throw new SpaceTokenError(
			`wrong token type: expected "${spec.typ}", got "${String(rawHeader.typ)}"`,
			'BadJwtType',
		);
	}

	if (typeof rawHeader.alg !== 'string' || !rawHeader.alg) {
		throw new SpaceTokenError(`missing token "alg"`, 'BadJwt');
	}

	if (spec.kid !== undefined && rawHeader.kid !== spec.kid) {
		throw new SpaceTokenError(
			`wrong token "kid": expected "${spec.kid}", got "${String(rawHeader.kid)}"`,
			'BadJwt',
		);
	}

	if (typeof rawPayload.iss !== 'string' || !rawPayload.iss) {
		throw new SpaceTokenError(`missing token "iss"`, 'BadJwtIss');
	}

	if (typeof rawPayload.sub !== 'string' || !rawPayload.sub) {
		throw new SpaceTokenError(`missing token "sub"`, 'BadJwtSub');
	}

	if (typeof rawPayload.exp !== 'number' || !Number.isFinite(rawPayload.exp)) {
		throw new SpaceTokenError(`missing token "exp"`, 'BadJwt');
	}

	if (spec.requireAud && (typeof rawPayload.aud !== 'string' || !rawPayload.aud)) {
		throw new SpaceTokenError(`missing token "aud"`, 'BadJwtAudience');
	}

	let cnf: { readonly kid: Did } | undefined;
	if (isJsonObject(rawPayload.cnf) && typeof rawPayload.cnf.kid === 'string' && isDid(rawPayload.cnf.kid)) {
		cnf = { kid: rawPayload.cnf.kid };
	}
	if (spec.requireCnf && cnf === undefined) {
		throw new SpaceTokenError(`missing token "cnf.kid"`, 'BadJwtCnf');
	}

	if (typeof rawPayload.jti !== 'string' || !rawPayload.jti) {
		throw new SpaceTokenError(`a ${type} token requires a "jti"`, 'BadJwt');
	}

	const iat = typeof rawPayload.iat === 'number' ? rawPayload.iat : Number.NaN;
	if (
		type === 'credential' &&
		(!Number.isFinite(iat) || rawPayload.exp <= iat || rawPayload.exp - iat > SPACE_CREDENTIAL_MAX_AGE_SEC)
	) {
		throw new SpaceTokenError(`invalid space credential lifetime`, 'BadJwt');
	}

	if (type === 'client_attestation' && rawPayload.iss !== rawPayload.sub) {
		throw new SpaceTokenError(`client attestation "iss" and "sub" must both be the client_id`, 'BadJwtIss');
	}

	let signature: Uint8Array<ArrayBuffer>;
	try {
		signature = fromBase64Url(sigB64);
	} catch (cause) {
		throw new SpaceTokenError(`malformed token signature`, 'BadJwt', { cause });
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
		header,
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `cnf` presence is validated above against `spec.requireCnf`
		payload: basePayload as SpaceTokenPayload<T>,
		signingInput: encodeUtf8(`${headerB64}.${payloadB64}`),
		signature,
	};
};

/** options for {@link verifySpaceToken} */
export interface VerifySpaceTokenOptions {
	/** resolves the issuer's signing key; retried once with `forceRefresh = true` on signature failure */
	readonly getSigningKey: (iss: string, forceRefresh: boolean) => SpaceSigningKey | Promise<SpaceSigningKey>;
	/** expected audience */
	readonly aud?: string;
	/** expected subject */
	readonly sub?: string;
	/** maximum token lifetime (`exp - iat`) in seconds */
	readonly maxAge?: number;
}

/**
 * verifies a space token's structure, claims, expiration, and signature
 *
 * @param type expected token type
 * @param jwt compact JWS
 * @param options verification options
 * @returns verified token
 * @throws {SpaceTokenError} if the token is malformed, expired, or invalid
 */
export const verifySpaceToken = async <T extends SpaceTokenType>(
	type: T,
	jwt: string,
	options: VerifySpaceTokenOptions,
): Promise<SpaceToken<T>> => {
	const { header, payload, signingInput, signature } = parseSpaceToken(type, jwt);
	const now = Math.floor(Date.now() / 1000);

	if (type === 'credential' && payload.iat > now + CLOCK_SKEW_SEC) {
		throw new SpaceTokenError(`space credential issued in the future`, 'BadJwt');
	}

	if (now - CLOCK_SKEW_SEC >= payload.exp) {
		throw new SpaceTokenError(`token expired`, 'JwtExpired');
	}

	if (
		options.maxAge !== undefined &&
		(!Number.isFinite(payload.iat) || payload.exp - payload.iat > options.maxAge)
	) {
		throw new SpaceTokenError(`token lifetime exceeds maximum`, 'BadJwt');
	}

	if (options.aud !== undefined && payload.aud !== options.aud) {
		throw new SpaceTokenError(`token audience does not match this service`, 'BadJwtAudience');
	}

	if (options.sub !== undefined && payload.sub !== options.sub) {
		throw new SpaceTokenError(`token subject does not match the requested space`, 'BadJwtSub');
	}

	await verifyTokenSignatureWithRetry(
		payload.iss,
		header.alg,
		signingInput,
		signature,
		options.getSigningKey,
	);
	return { header, payload };
};
