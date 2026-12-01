import { SpaceError } from '@atcute/space';

/** error raised when a DID document lacks a required `#atproto_pds` endpoint or `#atproto_kem` key */
export class SpaceHostResolutionError extends SpaceError {
	override name = 'SpaceHostResolutionError';
}

/** error raised when a single-use delegation token is requested more than once */
export class SpaceDelegationSpentError extends SpaceError {
	override name = 'SpaceDelegationSpentError';
}

/** error raised when a fetched space blob exceeds the configured byte limit */
export class SpaceBlobTooLargeError extends SpaceError {
	override name = 'SpaceBlobTooLargeError';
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
