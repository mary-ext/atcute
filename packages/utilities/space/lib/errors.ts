/** base error class for AT Protocol spaces operations */
export class SpaceError extends Error {
	override name = 'SpaceError';
}

/** error raised when space repository or record verification fails */
export class SpaceRepoVerificationError extends SpaceError {
	override name = 'SpaceRepoVerificationError';
}

/** error raised when reading or writing a space metadata archive fails */
export class SpaceMetaArchiveError extends SpaceError {
	override name = 'SpaceMetaArchiveError';
}

/** error raised when HPKE key encapsulation or decapsulation fails */
export class SpaceKemError extends SpaceError {
	override name = 'SpaceKemError';
}

/** error raised when an RFC 9421 response MAC request or verification fails */
export class SpaceMacError extends SpaceError {
	override name = 'SpaceMacError';
}

/** error raised when an RFC 9421 space credential proof-of-possession signature fails */
export class SpaceSignatureError extends SpaceError {
	override name = 'SpaceSignatureError';
}

/** machine-readable error codes for space token parsing and verification */
export type SpaceTokenErrorCode =
	| 'BadJwt'
	| 'BadJwtType'
	| 'BadJwtIss'
	| 'BadJwtSub'
	| 'BadJwtAudience'
	| 'BadJwtCnf'
	| 'BadJwtSignature'
	| 'JwtExpired';

/** error raised when creating, parsing, or verifying a space JWT fails */
export class SpaceTokenError extends SpaceError {
	override name = 'SpaceTokenError';
	readonly code: SpaceTokenErrorCode;

	/**
	 * creates a new space token error.
	 *
	 * @param message human-readable error description
	 * @param code machine-readable token error code
	 * @param options optional error options such as `cause`
	 */
	constructor(message: string, code: SpaceTokenErrorCode = 'BadJwt', options?: ErrorOptions) {
		super(message, options);
		this.code = code;
	}
}

/** machine-readable error codes for space credential request verification */
export type SpaceCredentialErrorCode =
	| 'MissingJwt'
	| 'BadJwt'
	| 'BadJwtType'
	| 'BadJwtIss'
	| 'BadJwtSub'
	| 'BadJwtCnf'
	| 'BadJwtSignature'
	| 'JwtExpired'
	| 'BadSpaceSignature'
	| 'BadSpaceAudience'
	| 'InvalidCredential';

/** error raised when verifying an incoming space credential request fails */
export class SpaceCredentialError extends SpaceError {
	override name = 'SpaceCredentialError';
	readonly code: SpaceCredentialErrorCode;

	/**
	 * creates a new space credential error.
	 *
	 * @param message human-readable error description
	 * @param code machine-readable credential error code
	 * @param options optional error options such as `cause`
	 */
	constructor(message: string, code: SpaceCredentialErrorCode, options?: ErrorOptions) {
		super(message, options);
		this.code = code;
	}
}
