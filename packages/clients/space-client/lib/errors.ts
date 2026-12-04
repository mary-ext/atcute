import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { SpaceError } from '@atcute/space';

// #region credential resolution errors

/** base error class for space credential resolution failures */
export class SpaceCredentialResolutionError extends SpaceError {
	override name = 'SpaceCredentialResolutionError';
	/** space ref that failed resolution */
	readonly space: SpaceRef;

	/**
	 * creates a new space credential resolution error.
	 *
	 * @param space space ref that failed resolution
	 * @param message error message
	 * @param options error options
	 */
	constructor(space: SpaceRef, message: string, options?: ErrorOptions) {
		super(message, options);
		this.space = space;
	}
}

/** error raised when the space authority reports that the space was deleted */
export class SpaceDeletedError extends SpaceCredentialResolutionError {
	override name = 'SpaceDeletedError';

	/**
	 * creates a new space-deleted error.
	 *
	 * @param space deleted space ref
	 * @param options error options
	 */
	constructor(space: SpaceRef, options?: ErrorOptions) {
		super(space, `space has been deleted; space=${space}`, options);
	}
}

/** reason a space authority refused to issue a credential */
export type SpaceAccessDeniedReason =
	| 'not_found'
	| 'account_not_authorized'
	| 'app_not_authorized'
	| 'not_authorized';

/** error raised when the space authority refuses access to the space */
export class SpaceAccessDeniedError extends SpaceCredentialResolutionError {
	override name = 'SpaceAccessDeniedError';
	/** reason the authority refused access */
	readonly reason: SpaceAccessDeniedReason;

	/**
	 * creates a new space access-denied error.
	 *
	 * @param space refused space ref
	 * @param reason refusal reason
	 * @param options error options
	 */
	constructor(space: SpaceRef, reason: SpaceAccessDeniedReason, options?: ErrorOptions) {
		super(space, `space access denied (${reason}); space=${space}`, options);
		this.reason = reason;
	}
}

/** account status making a space authority unavailable */
export type SpaceSuspendedReason = 'takendown' | 'deactivated' | 'suspended';

/** error raised when the space authority account is taken down, deactivated, or suspended */
export class SpaceSuspendedError extends SpaceCredentialResolutionError {
	override name = 'SpaceSuspendedError';
	/** authority account status */
	readonly reason: SpaceSuspendedReason;

	/**
	 * creates a new space-suspended error.
	 *
	 * @param space space ref whose authority is unavailable
	 * @param reason authority account status
	 * @param options error options
	 */
	constructor(space: SpaceRef, reason: SpaceSuspendedReason, options?: ErrorOptions) {
		super(space, `space authority is ${reason}; space=${space}`, options);
		this.reason = reason;
	}
}

/** token kind rejected by the space authority during `authorizeSpaceSync` */
export type SpaceRejectedTokenType = 'delegation' | 'client_attestation';

/** error raised when the space authority rejects a delegation token or client attestation */
export class SpaceTokenRejectedError extends SpaceCredentialResolutionError {
	override name = 'SpaceTokenRejectedError';
	/** kind of token rejected by the authority */
	readonly tokenType: SpaceRejectedTokenType;

	/**
	 * creates a new token-rejected error.
	 *
	 * @param space space ref being authorized
	 * @param tokenType rejected token kind
	 * @param options error options
	 */
	constructor(space: SpaceRef, tokenType: SpaceRejectedTokenType, options?: ErrorOptions) {
		super(space, `space authority rejected ${tokenType} token; space=${space}`, options);
		this.tokenType = tokenType;
	}
}

/** error raised when obtaining a delegation token fails */
export class SpaceDelegationError extends SpaceCredentialResolutionError {
	override name = 'SpaceDelegationError';

	/**
	 * creates a new space delegation error.
	 *
	 * @param space space ref for which delegation failed
	 * @param options error options
	 */
	constructor(space: SpaceRef, options?: ErrorOptions) {
		super(space, `failed to obtain delegation token; space=${space}`, options);
	}
}

/** error raised when resolving a space credential fails for an unexpected reason */
export class FailedSpaceCredentialResolutionError extends SpaceCredentialResolutionError {
	override name = 'FailedSpaceCredentialResolutionError';

	/**
	 * creates a new failed space credential resolution error.
	 *
	 * @param space space ref that failed resolution
	 * @param options error options
	 */
	constructor(space: SpaceRef, options?: ErrorOptions) {
		super(space, `failed to resolve space credential; space=${space}`, options);
	}
}

// #endregion

// #region reader and host errors

/** reason a DID document could not be resolved to a space host or `#atproto_kem` key */
export type SpaceHostResolutionReason = 'no_pds' | 'invalid_pds' | 'no_kem_key' | 'invalid_kem_key';

/** error raised when a DID document lacks a usable `#atproto_pds` endpoint or `#atproto_kem` key */
export class SpaceHostResolutionError extends SpaceError {
	override name = 'SpaceHostResolutionError';
	/** missing or invalid DID document material */
	readonly reason: SpaceHostResolutionReason;

	/**
	 * creates a new space host resolution error.
	 *
	 * @param message error message
	 * @param reason missing or invalid DID document material
	 * @param options error options
	 */
	constructor(message: string, reason: SpaceHostResolutionReason, options?: ErrorOptions) {
		super(message, options);
		this.reason = reason;
	}
}

/** reason a writer's repository is unavailable on its host */
export type SpaceRepoUnavailableReason =
	| 'not_found'
	| 'space_not_found'
	| 'takendown'
	| 'deactivated'
	| 'suspended';

/** error raised when a writer's repository is unavailable on its host */
export class SpaceRepoUnavailableError extends SpaceError {
	override name = 'SpaceRepoUnavailableError';
	/** writer DID */
	readonly repo: Did;
	/** unavailability reason reported by the writer's host */
	readonly reason: SpaceRepoUnavailableReason;

	/**
	 * creates a new space repo-unavailable error.
	 *
	 * @param repo writer DID
	 * @param reason unavailability reason
	 * @param options error options
	 */
	constructor(repo: Did, reason: SpaceRepoUnavailableReason, options?: ErrorOptions) {
		const detail = reason === 'space_not_found' ? `space not found on repo host` : `space repo is ${reason}`;
		super(`${detail}; repo=${repo}`, options);
		this.repo = repo;
		this.reason = reason;
	}
}

/** error raised when a fetched space blob exceeds the configured byte limit */
export class SpaceBlobTooLargeError extends SpaceError {
	override name = 'SpaceBlobTooLargeError';
	/** maximum allowed size in bytes */
	readonly limit: number;

	/**
	 * creates a new blob-too-large error.
	 *
	 * @param limit maximum allowed size in bytes
	 */
	constructor(limit: number) {
		super(`space blob exceeds maximum size of ${limit} bytes`);
		this.limit = limit;
	}
}

/** error raised when fetched space blob bytes do not match their expected CID */
export class SpaceBlobCidMismatchError extends SpaceError {
	override name = 'SpaceBlobCidMismatchError';
	/** expected CID string */
	readonly cid: string;

	/**
	 * creates a new blob CID mismatch error.
	 *
	 * @param cid expected CID string
	 */
	constructor(cid: string) {
		super(`space blob bytes do not match CID ${cid}`);
		this.cid = cid;
	}
}

// #endregion
