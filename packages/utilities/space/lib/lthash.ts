import * as CID from '@atcute/cid';
import { type Nsid, type RecordKey, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import { encodeUtf8, equals, toSha256, toSha256Sync } from '@atcute/uint8array';

import { SpaceRepoVerificationError } from './errors.ts';
import { blake3Xof } from './internal/blake3.ts';

const LANES = 1024;
const LANE_BYTES = 2;

/** byte length of an `LtHash` state (2048 bytes) */
export const LTHASH_STATE_BYTES = LANES * LANE_BYTES;

/** 32-byte SHA-256 digest of an empty `LtHash` */
export const EMPTY_SPACE_REPO_HASH: Uint8Array<ArrayBuffer> = toSha256Sync(
	new Uint8Array(LTHASH_STATE_BYTES),
);

/** parsed record path components */
export interface RecordPathParts {
	/** record collection */
	readonly collection: Nsid;
	/** record key */
	readonly rkey: RecordKey;
}

/** record path string (`{collection}/{rkey}`) */
export type RecordPathString<
	TCollection extends Nsid = Nsid,
	TRkey extends RecordKey = RecordKey,
> = `${TCollection}/${TRkey}`;

/** repository mutation for {@link LtHash.applyOp} */
export interface SpaceRepoOp {
	/** record collection */
	readonly collection: Nsid;
	/** record key */
	readonly rkey: RecordKey;
	/** new record CID, or null for deletes */
	readonly cid: CID.Cid | string | null;
	/** previous record CID, or null for creates */
	readonly prev: CID.Cid | string | null;
}

/**
 * formats a `{collection}/{rkey}` record path
 *
 * @param collection record collection
 * @param rkey record key
 * @returns formatted record path
 */
export const formatRecordPath = <TCollection extends Nsid, TRkey extends RecordKey>(
	collection: TCollection,
	rkey: TRkey,
): RecordPathString<TCollection, TRkey> => {
	return `${collection}/${rkey}`;
};

/**
 * parses a `{collection}/{rkey}` record path
 *
 * @param path record path
 * @returns parsed collection and record key
 * @throws {SpaceRepoVerificationError} if `path` is invalid
 */
export const parseRecordPath = (path: string): RecordPathParts => {
	const slash = path.indexOf('/');
	if (slash === -1 || path.indexOf('/', slash + 1) !== -1) {
		throw new SpaceRepoVerificationError(`invalid record path: ${path}`);
	}

	const collection = path.slice(0, slash);
	const rkey = path.slice(slash + 1);

	if (!isNsid(collection)) {
		throw new SpaceRepoVerificationError(`invalid NSID in record path: ${path}`);
	}

	if (!isRecordKey(rkey)) {
		throw new SpaceRepoVerificationError(`invalid record key in record path: ${path}`);
	}

	return { collection, rkey };
};

/**
 * formats a `{collection}/{rkey}/{cid}` element for `LtHash`
 *
 * @param collection record collection
 * @param rkey record key
 * @param cid record CID
 * @returns formatted element string
 */
export const formatSetHashElement = (
	collection: Nsid,
	rkey: RecordKey,
	cid: CID.Cid | string,
): `${Nsid}/${RecordKey}/${string}` => {
	const cidStr = typeof cid === 'string' ? cid : CID.toString(cid);
	return `${collection}/${rkey}/${cidStr}`;
};

/** homomorphic set hash (`LtHash`) for space repositories */
export class LtHash {
	readonly #bytes: Uint8Array<ArrayBuffer>;

	/**
	 * creates an `LtHash`, copying `state` if provided
	 *
	 * @param state 2048-byte state buffer
	 * @throws {TypeError} if `state` is not 2048 bytes
	 */
	constructor(state?: Uint8Array | null) {
		if (state !== undefined && state !== null && state.length !== LTHASH_STATE_BYTES) {
			throw new TypeError(`LtHash state must be ${LTHASH_STATE_BYTES} bytes, got ${state.length}`);
		}

		this.#bytes = new Uint8Array(LTHASH_STATE_BYTES);
		if (state !== undefined && state !== null) {
			this.#bytes.set(state);
		}
	}

	/**
	 * creates an empty `LtHash`
	 *
	 * @returns empty `LtHash`
	 */
	static empty(): LtHash {
		return new LtHash();
	}

	/**
	 * creates an `LtHash` by copying a persisted state, or an empty hash if nullish
	 *
	 * @param state 2048-byte state buffer
	 * @returns new `LtHash`
	 * @throws {TypeError} if `state` is not 2048 bytes
	 */
	static fromState(state: Uint8Array | null | undefined): LtHash {
		return new LtHash(state);
	}

	/**
	 * clones this `LtHash`
	 *
	 * @returns cloned `LtHash`
	 */
	clone(): LtHash {
		return new LtHash(this.#bytes);
	}

	/**
	 * adds an element string
	 *
	 * @param element element string
	 * @returns this `LtHash`
	 */
	add(element: string): this {
		const expanded = blake3Xof(encodeUtf8(element), LTHASH_STATE_BYTES);
		const bytes = this.#bytes;

		for (let i = 0; i < LTHASH_STATE_BYTES; i += 2) {
			const a = bytes[i]! | (bytes[i + 1]! << 8);
			const b = expanded[i]! | (expanded[i + 1]! << 8);
			const sum = (a + b) & 0xffff;
			bytes[i] = sum & 0xff;
			bytes[i + 1] = sum >>> 8;
		}

		return this;
	}

	/**
	 * removes an element string
	 *
	 * @param element element string
	 * @returns this `LtHash`
	 */
	remove(element: string): this {
		const expanded = blake3Xof(encodeUtf8(element), LTHASH_STATE_BYTES);
		const bytes = this.#bytes;

		for (let i = 0; i < LTHASH_STATE_BYTES; i += 2) {
			const a = bytes[i]! | (bytes[i + 1]! << 8);
			const b = expanded[i]! | (expanded[i + 1]! << 8);
			const diff = (a - b) & 0xffff;
			bytes[i] = diff & 0xff;
			bytes[i + 1] = diff >>> 8;
		}

		return this;
	}

	/**
	 * adds a record entry
	 *
	 * @param collection record collection
	 * @param rkey record key
	 * @param cid record CID
	 * @returns this `LtHash`
	 */
	addRecord(collection: Nsid, rkey: RecordKey, cid: CID.Cid | string): this {
		return this.add(formatSetHashElement(collection, rkey, cid));
	}

	/**
	 * removes a record entry
	 *
	 * @param collection record collection
	 * @param rkey record key
	 * @param cid record CID
	 * @returns this `LtHash`
	 */
	removeRecord(collection: Nsid, rkey: RecordKey, cid: CID.Cid | string): this {
		return this.remove(formatSetHashElement(collection, rkey, cid));
	}

	/**
	 * applies a repository operation
	 *
	 * @param op repository operation
	 * @returns this `LtHash`
	 */
	applyOp(op: SpaceRepoOp): this {
		if (op.prev !== null) {
			this.removeRecord(op.collection, op.rkey, op.prev);
		}
		if (op.cid !== null) {
			this.addRecord(op.collection, op.rkey, op.cid);
		}
		return this;
	}

	/**
	 * applies an iterable of repository operations
	 *
	 * @param ops repository operations
	 * @returns this `LtHash`
	 */
	applyOps(ops: Iterable<SpaceRepoOp>): this {
		for (const op of ops) {
			this.applyOp(op);
		}
		return this;
	}

	/**
	 * returns a 2048-byte copy of the state
	 *
	 * @returns 2048-byte state copy
	 */
	state(): Uint8Array<ArrayBuffer> {
		return this.#bytes.slice();
	}

	/**
	 * computes the 32-byte SHA-256 digest asynchronously
	 *
	 * @returns 32-byte SHA-256 digest
	 */
	digest(): Promise<Uint8Array<ArrayBuffer>> {
		return toSha256(this.#bytes);
	}

	/**
	 * computes the 32-byte SHA-256 digest synchronously
	 *
	 * @returns 32-byte SHA-256 digest
	 */
	digestSync(): Uint8Array<ArrayBuffer> {
		return toSha256Sync(this.#bytes);
	}

	/**
	 * checks whether the state is empty
	 *
	 * @returns true if all state bytes are zero
	 */
	isEmpty(): boolean {
		const bytes = this.#bytes;
		for (let i = 0; i < LTHASH_STATE_BYTES; i++) {
			if (bytes[i] !== 0) {
				return false;
			}
		}
		return true;
	}

	/**
	 * checks whether another `LtHash` has the same state
	 *
	 * @param other `LtHash` to compare
	 * @returns true if states match
	 */
	equals(other: LtHash): boolean {
		return equals(this.#bytes, other.#bytes);
	}

	/**
	 * checks whether this `LtHash`'s digest matches `digest`
	 *
	 * @param digest 32-byte SHA-256 digest
	 * @returns true if digests match
	 */
	matchesDigest(digest: Uint8Array): boolean {
		return equals(this.digestSync(), digest);
	}
}
