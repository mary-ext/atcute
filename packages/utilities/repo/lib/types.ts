import type { CarEntry } from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import { type Bytes, isBytes } from '@atcute/cbor';
import { type CidLink, isCidLink } from '@atcute/cid';

/** represents a single record entry read from a repository CAR archive */
export class RepoEntry {
	/** the collection this record belongs to */
	readonly collection: string;
	/** record key */
	readonly rkey: string;
	/** CID of this record */
	readonly cid: CidLink;
	/** the associated CarEntry for this record */
	readonly carEntry: CarEntry;

	/** @internal */
	constructor(collection: string, rkey: string, cid: CidLink, carEntry: CarEntry) {
		this.collection = collection;
		this.rkey = rkey;
		this.cid = cid;
		this.carEntry = carEntry;
	}

	/** raw CBOR contents of this record */
	get bytes(): Uint8Array {
		return this.carEntry.bytes;
	}

	/** decoded contents of this record */
	get record(): unknown {
		return CBOR.decode(this.bytes);
	}
}

/** options for reading a repository */
export interface RepoReaderOptions {
	/**
	 * verifies each block against its CID; disable for trusted or separately verified archives
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
}

/** unsigned AT Protocol v3 repository commit object */
export interface UnsignedCommit {
	/** repository format version (always 3) */
	version: 3;
	/** DID of the repository owner */
	did: string;
	/** CID of the root MST node */
	data: CidLink;
	/** monotonically increasing revision TID */
	rev: string;
	/** backwards compatibility with v2, history bookkeeping is not required */
	prev: CidLink | null;
}

/** signed AT Protocol v3 repository commit object */
export interface Commit extends UnsignedCommit {
	/** cryptographic signature over the DAG-CBOR-encoded {@link UnsignedCommit} */
	sig: Bytes;
}

/**
 * checks if value is a valid signed v3 commit object
 *
 * @param value value to check
 * @returns true if the value is a valid commit object, false otherwise
 */
export const isCommit = (value: unknown): value is Commit => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof Commit, unknown>> = value;

	return (
		obj.version === 3 &&
		typeof obj.did === 'string' &&
		isCidLink(obj.data) &&
		typeof obj.rev === 'string' &&
		(obj.prev === null || isCidLink(obj.prev)) &&
		isBytes(obj.sig)
	);
};
