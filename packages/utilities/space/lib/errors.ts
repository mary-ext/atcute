/** discriminated result type returned by fallible parsing and verification operations */
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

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
