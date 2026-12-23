import type * as t from './types.ts';

/** base error for this package */
export class PlcError extends Error {
	override name = 'PlcError';
}

/** reason that an operation doesn't fit into the log of its identity */
export type ImproperOperationReason =
	| 'did is tombstoned'
	| 'entry belongs to another did'
	| 'expected genesis op to not be tombstone'
	| 'expected null prev on genesis op'
	| 'expected op to be nullified'
	| 'expected op to not be nullified'
	| 'expected prev op'
	| 'expected timestamp to be later than the last op'
	| 'invalid timestamp'
	| 'prev does not match the base op'
	| 'prev op not in history';

/** thrown when an operation doesn't fit into the log of its identity */
export class ImproperOperationError extends PlcError {
	override name = 'ImproperOperationError';
	/** offending operation */
	readonly operation: t.CompatibleOperationOrTombstone;
	/** what's wrong with the operation */
	readonly reason: ImproperOperationReason;

	/**
	 * creates an improper operation error
	 *
	 * @param operation offending operation
	 * @param reason what's wrong with the operation
	 */
	constructor(operation: t.CompatibleOperationOrTombstone, reason: ImproperOperationReason) {
		super(`improper operation; reason=${reason}`);
		this.operation = operation;
		this.reason = reason;
	}
}

/** thrown when an operation isn't signed by any of the keys allowed to */
export class InvalidSignatureError extends PlcError {
	override name = 'InvalidSignatureError';
	/** offending operation */
	readonly operation: t.CompatibleOperationOrTombstone;
	/** keys which were allowed to sign the operation */
	readonly allowedSigners: readonly t.DidKeyString[];

	/**
	 * creates an invalid signature error
	 *
	 * @param operation offending operation
	 * @param allowedSigners keys which were allowed to sign the operation
	 */
	constructor(operation: t.CompatibleOperationOrTombstone, allowedSigners: readonly t.DidKeyString[]) {
		super(`invalid signature; allowed=${allowedSigners.join(',')}`);
		this.operation = operation;
		this.allowedSigners = allowedSigners;
	}
}

/** thrown when an operation doesn't match the CID it was listed with */
export class InvalidHashError extends PlcError {
	override name = 'InvalidHashError';
	/** offending operation */
	readonly operation: t.CompatibleOperationOrTombstone;
	/** CID the operation was listed with */
	readonly cid: string;
	/** computed CID */
	readonly actual: string;

	/**
	 * creates an invalid hash error
	 *
	 * @param operation offending operation
	 * @param cid CID the operation was listed with
	 * @param actual computed CID
	 */
	constructor(operation: t.CompatibleOperationOrTombstone, cid: string, actual: string) {
		super(`operation does not match its cid; expected=${cid}; actual=${actual}`);
		this.operation = operation;
		this.cid = cid;
		this.actual = actual;
	}
}

/** thrown when a genesis operation belongs to another DID */
export class GenesisHashError extends PlcError {
	override name = 'GenesisHashError';
	/** offending operation */
	readonly operation: t.CompatibleOperation;
	/** expected DID */
	readonly did: t.DidPlcString;
	/** DID derived from the operation */
	readonly actual: t.DidPlcString;

	/**
	 * creates a genesis hash error
	 *
	 * @param operation offending operation
	 * @param did expected DID
	 * @param actual DID derived from the operation
	 */
	constructor(operation: t.CompatibleOperation, did: t.DidPlcString, actual: t.DidPlcString) {
		super(`genesis operation belongs to another did; expected=${did}; actual=${actual}`);
		this.operation = operation;
		this.did = did;
		this.actual = actual;
	}
}

/** thrown when a dispute is made after the dispute window has passed */
export class LateDisputeError extends PlcError {
	override name = 'LateDisputeError';
	/** offending operation */
	readonly operation: t.CompatibleOperationOrTombstone;
	/** milliseconds between the disputed operation and the dispute */
	readonly lapsed: number;

	/**
	 * creates a late dispute error
	 *
	 * @param operation offending operation
	 * @param lapsed milliseconds between the disputed operation and the dispute
	 */
	constructor(operation: t.CompatibleOperationOrTombstone, lapsed: number) {
		super(`dispute made outside of the permitted window; lapsed=${lapsed}`);
		this.operation = operation;
		this.lapsed = lapsed;
	}
}

/** constraint violated by an operation */
export type OperationConstraintCode =
	| 'invalid_alias'
	| 'invalid_operation'
	| 'invalid_rotation_key'
	| 'invalid_service'
	| 'invalid_verification_method'
	| 'operation_too_large';

/** thrown when an operation wouldn't be accepted by a directory */
export class OperationConstraintError extends PlcError {
	override name = 'OperationConstraintError';
	/** violated constraint */
	readonly code: OperationConstraintCode;

	/**
	 * creates an operation constraint error
	 *
	 * @param code violated constraint
	 * @param message error description
	 */
	constructor(code: OperationConstraintCode, message: string) {
		super(message);
		this.code = code;
	}
}

/** thrown when a directory returns something other than what was asked for */
export class InvalidResponseError extends PlcError {
	override name = 'InvalidResponseError';

	/**
	 * creates an invalid response error
	 *
	 * @param reason what's wrong with the response
	 * @param options error options, with the underlying error as the cause if there is one
	 */
	constructor(reason: string, options?: ErrorOptions) {
		super(`invalid response; reason=${reason}`, options);
	}
}
