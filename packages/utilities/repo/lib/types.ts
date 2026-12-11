import type { CarEntry } from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import { type Bytes, BytesWrapper, isBytes } from '@atcute/cbor';
import { type CidLink, CidLinkWrapper, isCidLink } from '@atcute/cid';

/** record entry read from a repository CAR archive */
export class RepoEntry {
	/** record collection */
	readonly collection: string;
	/** record key */
	readonly rkey: string;
	/** record CID */
	readonly cid: CidLink;
	/** underlying CAR entry */
	readonly carEntry: CarEntry;

	/** @internal */
	constructor(collection: string, rkey: string, cid: CidLink, carEntry: CarEntry) {
		this.collection = collection;
		this.rkey = rkey;
		this.cid = cid;
		this.carEntry = carEntry;
	}

	/** raw CBOR bytes of the record */
	get bytes(): Uint8Array {
		return this.carEntry.bytes;
	}

	/** decoded record data */
	get record(): unknown {
		return CBOR.decode(this.bytes);
	}
}

/** options for reading a repository */
export interface RepoReaderOptions {
	/**
	 * verify each block against its CID
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
}

/** unsigned AT Protocol v3 repository commit */
export interface UnsignedCommit {
	/** repository format version */
	version: 3;
	/** repository owner DID */
	did: string;
	/** root MST node CID */
	data: CidLink;
	/** revision TID */
	rev: string;
	/** previous commit CID, unused in v3 */
	prev: CidLink | null;
}

/** signed AT Protocol v3 repository commit */
export interface Commit extends UnsignedCommit {
	/** signature over the encoded {@link UnsignedCommit} */
	sig: Bytes;
}

/**
 * checks if a value is a signed v3 commit
 *
 * @param value value to check
 * @returns true if the value is a valid commit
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

/**
 * checks if a CBOR-decoded value is a signed v3 commit with real tag-42 links and byte-string signature
 *
 * @param value decoded CBOR value to check
 * @returns true if the value is a valid CBOR-decoded commit
 * @internal
 */
export const isDecodedCommit = (value: unknown): value is Commit => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof Commit, unknown>> = value;

	return (
		obj.version === 3 &&
		typeof obj.did === 'string' &&
		obj.data instanceof CidLinkWrapper &&
		typeof obj.rev === 'string' &&
		(obj.prev === null || obj.prev instanceof CidLinkWrapper) &&
		obj.sig instanceof BytesWrapper
	);
};
