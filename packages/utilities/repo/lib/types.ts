import type { CarEntry } from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import { type Bytes, isBytes } from '@atcute/cbor';
import { type CidLink, isCidLink } from '@atcute/cid';

import type { CarBlockIndex } from './utils/car-index.ts';

/**
 * reference to a block in an indexed CAR
 *
 * @internal
 */
export interface CarBlockRef {
	index: CarBlockIndex;
	slot: number;
}

/** record entry read from a repository CAR */
export class RepoEntry {
	#decoded = false;
	#record: unknown;

	/** record collection */
	readonly collection: string;
	/** record key */
	readonly rkey: string;
	/** record CID */
	readonly cid: CidLink;

	readonly #source: CarEntry | CarBlockRef;

	/** @internal */
	constructor(collection: string, rkey: string, cid: CidLink, source: CarEntry | CarBlockRef) {
		this.collection = collection;
		this.rkey = rkey;
		this.cid = cid;
		this.#source = source;
	}

	/** underlying CAR entry */
	get carEntry(): CarEntry {
		const source = this.#source;
		return 'index' in source ? source.index.entryAt(source.slot) : source;
	}

	/** raw DAG-CBOR record bytes */
	get bytes(): Uint8Array {
		const source = this.#source;
		return 'index' in source ? source.index.bytesAt(source.slot) : source.bytes;
	}

	/** decoded record, decoded lazily on first access */
	get record(): unknown {
		if (!this.#decoded) {
			this.#record = CBOR.decode(this.bytes);
			this.#decoded = true;
		}

		return this.#record;
	}
}

/** options for repository CAR readers */
export interface RepoReaderOptions {
	/**
	 * verify each block against its CID
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
}

/** unsigned v3 repository commit */
export interface UnsignedCommit {
	/** format version */
	version: 3;
	/** repository DID */
	did: string;
	/** MST root CID */
	data: CidLink;
	/** revision TID */
	rev: string;
	/** previous commit CID, unused in v3 */
	prev: CidLink | null;
}

/** signed v3 repository commit */
export interface Commit extends UnsignedCommit {
	/** signature over the encoded {@link UnsignedCommit} */
	sig: Bytes;
}

/** operation from a firehose `#commit` event */
export interface CommitOp {
	/** operation type */
	action: 'create' | 'update' | 'delete' | (string & {});
	/** MST key (`collection/rkey`) */
	path: string;
	/** new record CID, or null for deletes */
	cid: CidLink | null;
	/** previous record CID */
	prev?: CidLink | null;
}

/**
 * checks if a value is a signed v3 commit
 *
 * @param value value to check
 * @returns true if valid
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
