import type { Did } from '@atcute/lexicons/syntax';

export type DidPlcString = Did<'plc'>;

export type DidKeyString = Did<'key'>;

export interface Service {
	type: string;
	endpoint: string;
}

/** identity fields carried by an operation. every operation replaces all of them */
export interface OperationData {
	/** keys allowed to sign the next operation, highest priority first */
	rotationKeys: DidKeyString[];
	/** public keys by ID, like `atproto` */
	verificationMethods: Record<string, DidKeyString>;
	/** aliases, the first `at://` one being the atproto handle */
	alsoKnownAs: string[];
	/** services by ID, like `atproto_pds` */
	services: Record<string, Service>;
}

/** current state of an identity */
export interface DocumentData extends OperationData {
	/** DID of the identity */
	did: DidPlcString;
}

// #region operations

export interface UnsignedLegacyCreateOperation {
	type: 'create';
	prev: null;
	signingKey: DidKeyString;
	recoveryKey: DidKeyString;
	handle: string;
	service: string;
}

/** deprecated genesis operation. found in existing logs, but no longer accepted by plc.directory */
export interface LegacyCreateOperation extends UnsignedLegacyCreateOperation {
	sig: string;
}

export interface UnsignedOperation extends OperationData {
	type: 'plc_operation';
	/** CID of the operation this follows, or null on a genesis operation */
	prev: string | null;
}

export interface Operation extends UnsignedOperation {
	sig: string;
}

export interface UnsignedTombstone {
	type: 'plc_tombstone';
	/** CID of the operation this follows */
	prev: string;
}

/** operation deactivating an identity */
export interface Tombstone extends UnsignedTombstone {
	sig: string;
}

export type CompatibleOperation = Operation | LegacyCreateOperation;

export type OperationOrTombstone = Operation | Tombstone;

export type CompatibleOperationOrTombstone = CompatibleOperation | Tombstone;

export type UnsignedOperationOrTombstone = UnsignedOperation | UnsignedTombstone;

// #endregion

// #region log entries

interface BaseEntry<T extends CompatibleOperationOrTombstone> {
	/** identity the operation belongs to */
	did: DidPlcString;
	operation: T;
	/** CID of the operation */
	cid: string;
	/** when the directory accepted the operation */
	createdAt: string;
}

/** operation as recorded in an audit log */
export interface AuditEntry<
	T extends CompatibleOperationOrTombstone = CompatibleOperationOrTombstone,
> extends BaseEntry<T> {
	/** whether the operation was undone by a dispute */
	nullified: boolean;
}

/** operation as listed in a directory export. it can still be nullified by an entry that comes later */
export interface SequencedEntry extends BaseEntry<CompatibleOperationOrTombstone> {
	type: 'sequenced_op';
	/** position in the export, used as a cursor */
	seq: number;
}

// #endregion

/** status of a directory */
export interface PlcHealth {
	/** version the directory is running */
	version: string;
}

/** signer for operations, which `PrivateKey` from `@atcute/crypto` satisfies */
export interface PlcSigner {
	/**
	 * signs an encoded operation
	 *
	 * @param data encoded unsigned operation
	 * @returns ECDSA signature over the SHA-256 digest of `data`, as 64 raw bytes with a low S value
	 */
	sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
}
