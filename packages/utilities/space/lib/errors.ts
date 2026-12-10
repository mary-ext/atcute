/** base error for space operations */
export class SpaceError extends Error {
	override name = 'SpaceError';
}

/** thrown when space repository or record verification fails */
export class SpaceRepoVerificationError extends SpaceError {
	override name = 'SpaceRepoVerificationError';
}

/** thrown when reading or writing a space metadata archive fails */
export class SpaceMetaArchiveError extends SpaceError {
	override name = 'SpaceMetaArchiveError';
}

/** thrown when HPKE encapsulation or decapsulation fails */
export class SpaceKemError extends SpaceError {
	override name = 'SpaceKemError';
}

/** thrown when response MAC parsing or verification fails */
export class SpaceMacError extends SpaceError {
	override name = 'SpaceMacError';
}

/** thrown when credential proof-of-possession signing or verification fails */
export class SpaceSignatureError extends SpaceError {
	override name = 'SpaceSignatureError';
}

/** error codes for space token parsing and verification */
export type SpaceTokenErrorCode =
	| 'BadJwt'
	| 'BadJwtType'
	| 'BadJwtIss'
	| 'BadJwtSub'
	| 'BadJwtAudience'
	| 'BadJwtCnf'
	| 'BadJwtSignature'
	| 'JwtExpired';

/** thrown when creating, parsing, or verifying a space token fails */
export class SpaceTokenError extends SpaceError {
	override name = 'SpaceTokenError';
	/** token error code */
	readonly code: SpaceTokenErrorCode;

	/**
	 * creates a space token error
	 *
	 * @param message error description
	 * @param code token error code
	 * @param options error options
	 */
	constructor(message: string, code: SpaceTokenErrorCode = 'BadJwt', options?: ErrorOptions) {
		super(message, options);
		this.code = code;
	}
}

/** error codes for space credential verification */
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

/** thrown when space credential verification fails */
export class SpaceCredentialError extends SpaceError {
	override name = 'SpaceCredentialError';
	/** credential error code */
	readonly code: SpaceCredentialErrorCode;

	/**
	 * creates a space credential error
	 *
	 * @param message error description
	 * @param code credential error code
	 * @param options error options
	 */
	constructor(message: string, code: SpaceCredentialErrorCode, options?: ErrorOptions) {
		super(message, options);
		this.code = code;
	}
}
