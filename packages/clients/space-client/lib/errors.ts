import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { SpaceError } from '@atcute/space';

// #region credential resolution errors

/** base error for space credential resolution failures */
export class SpaceCredentialResolutionError extends SpaceError {
	override name = 'SpaceCredentialResolutionError';
	/** space ref */
	readonly space: SpaceRef;

	/**
	 * creates a space credential resolution error
	 *
	 * @param space space ref
	 * @param message error description
	 * @param options error options
	 */
	constructor(space: SpaceRef, message: string, options?: ErrorOptions) {
		super(message, options);
		this.space = space;
	}
}

/** thrown when the space authority reports the space was deleted */
export class SpaceDeletedError extends SpaceCredentialResolutionError {
	override name = 'SpaceDeletedError';

	/**
	 * creates a space-deleted error
	 *
	 * @param space deleted space ref
	 * @param options error options
	 */
	constructor(space: SpaceRef, options?: ErrorOptions) {
		super(space, `space has been deleted; space=${space}`, options);
	}
}

/** reason a space authority refused access */
export type SpaceAccessDeniedReason =
	| 'not_found'
	| 'account_not_authorized'
	| 'app_not_authorized'
	| 'not_authorized';

/** thrown when the space authority refuses access */
export class SpaceAccessDeniedError extends SpaceCredentialResolutionError {
	override name = 'SpaceAccessDeniedError';
	/** refusal reason */
	readonly reason: SpaceAccessDeniedReason;

	/**
	 * creates a space access-denied error
	 *
	 * @param space space ref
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

/** thrown when the space authority account is unavailable */
export class SpaceSuspendedError extends SpaceCredentialResolutionError {
	override name = 'SpaceSuspendedError';
	/** authority account status */
	readonly reason: SpaceSuspendedReason;

	/**
	 * creates a space-suspended error
	 *
	 * @param space space ref
	 * @param reason authority account status
	 * @param options error options
	 */
	constructor(space: SpaceRef, reason: SpaceSuspendedReason, options?: ErrorOptions) {
		super(space, `space authority is ${reason}; space=${space}`, options);
		this.reason = reason;
	}
}

/** token kind rejected during `authorizeSpaceSync` */
export type SpaceRejectedTokenType = 'delegation' | 'client_attestation';

/** thrown when the space authority rejects a delegation or client attestation token */
export class SpaceTokenRejectedError extends SpaceCredentialResolutionError {
	override name = 'SpaceTokenRejectedError';
	/** rejected token kind */
	readonly tokenType: SpaceRejectedTokenType;

	/**
	 * creates a token-rejected error
	 *
	 * @param space space ref
	 * @param tokenType rejected token kind
	 * @param options error options
	 */
	constructor(space: SpaceRef, tokenType: SpaceRejectedTokenType, options?: ErrorOptions) {
		super(space, `space authority rejected ${tokenType} token; space=${space}`, options);
		this.tokenType = tokenType;
	}
}

/** thrown when obtaining a delegation token fails */
export class SpaceDelegationError extends SpaceCredentialResolutionError {
	override name = 'SpaceDelegationError';

	/**
	 * creates a space delegation error
	 *
	 * @param space space ref
	 * @param options error options
	 */
	constructor(space: SpaceRef, options?: ErrorOptions) {
		super(space, `failed to obtain delegation token; space=${space}`, options);
	}
}

/** thrown when credential resolution fails unexpectedly */
export class FailedSpaceCredentialResolutionError extends SpaceCredentialResolutionError {
	override name = 'FailedSpaceCredentialResolutionError';

	/**
	 * creates a failed credential resolution error
	 *
	 * @param space space ref
	 * @param options error options
	 */
	constructor(space: SpaceRef, options?: ErrorOptions) {
		super(space, `failed to resolve space credential; space=${space}`, options);
	}
}

// #endregion

// #region reader and host errors

/** reason a DID document could not be resolved to a host or `#atproto_kem` key */
export type SpaceHostResolutionReason = 'no_pds' | 'invalid_pds' | 'no_kem_key' | 'invalid_kem_key';

/** thrown when a DID document lacks a usable PDS endpoint or `#atproto_kem` key */
export class SpaceHostResolutionError extends SpaceError {
	override name = 'SpaceHostResolutionError';
	/** resolution failure reason */
	readonly reason: SpaceHostResolutionReason;

	/**
	 * creates a host resolution error
	 *
	 * @param message error description
	 * @param reason resolution failure reason
	 * @param options error options
	 */
	constructor(message: string, reason: SpaceHostResolutionReason, options?: ErrorOptions) {
		super(message, options);
		this.reason = reason;
	}
}

/** reason a writer's repository is unavailable */
export type SpaceRepoUnavailableReason =
	| 'not_found'
	| 'space_not_found'
	| 'takendown'
	| 'deactivated'
	| 'suspended';

/** thrown when a writer's repository is unavailable */
export class SpaceRepoUnavailableError extends SpaceError {
	override name = 'SpaceRepoUnavailableError';
	/** writer DID */
	readonly repo: Did;
	/** unavailability reason */
	readonly reason: SpaceRepoUnavailableReason;

	/**
	 * creates a repo-unavailable error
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

/** thrown when a fetched blob exceeds `maxBytes` */
export class SpaceBlobTooLargeError extends SpaceError {
	override name = 'SpaceBlobTooLargeError';
	/** maximum allowed size in bytes */
	readonly limit: number;

	/**
	 * creates a blob-too-large error
	 *
	 * @param limit maximum allowed size in bytes
	 */
	constructor(limit: number) {
		super(`space blob exceeds maximum size of ${limit} bytes`);
		this.limit = limit;
	}
}

/** thrown when fetched blob bytes do not match their CID */
export class SpaceBlobCidMismatchError extends SpaceError {
	override name = 'SpaceBlobCidMismatchError';
	/** expected CID */
	readonly cid: string;

	/**
	 * creates a blob CID mismatch error
	 *
	 * @param cid expected CID
	 */
	constructor(cid: string) {
		super(`space blob bytes do not match CID ${cid}`);
		this.cid = cid;
	}
}

// #endregion
