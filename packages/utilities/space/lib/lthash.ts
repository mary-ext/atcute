import * as CID from '@atcute/cid';
import { type Nsid, type RecordKey, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import { encodeUtf8, equals, toSha256, toSha256Sync } from '@atcute/uint8array';

import { type Result, SpaceRepoVerificationError } from './errors.ts';
import { blake3Xof } from './internal/blake3.ts';

const LANES = 1024;
const LANE_BYTES = 2;

/** byte length of an `LtHash` state (1024 little-endian u16 lanes) */
export const LTHASH_STATE_BYTES = LANES * LANE_BYTES;

/** 32-byte SHA-256 digest of an empty space repository (`LtHash` of 2048 zero bytes) */
export const EMPTY_SPACE_REPO_HASH: Uint8Array<ArrayBuffer> = toSha256Sync(
	new Uint8Array(LTHASH_STATE_BYTES),
);

/** parsed collection and record key components of a space record path */
export interface RecordPathParts {
	readonly collection: Nsid;
	readonly rkey: RecordKey;
}

/** string form of a space record path (`{collection}/{rkey}`) */
export type RecordPathString<
	TCollection extends Nsid = Nsid,
	TRkey extends RecordKey = RecordKey,
> = `${TCollection}/${TRkey}`;

/** a single repository mutation applied to an `LtHash` */
export interface SpaceRepoOp {
	readonly collection: Nsid;
	readonly rkey: RecordKey;
	/** new record CID, or `null` for a delete */
	readonly cid: CID.Cid | string | null;
	/** previous record CID, or `null` for a create */
	readonly prev: CID.Cid | string | null;
}

/**
 * formats a collection NSID and record key into a `{collection}/{rkey}` path.
 *
 * @param collection record collection NSID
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
 * parses a `{collection}/{rkey}` record path.
 *
 * @param path record path string to parse
 * @returns parsed collection and rkey, or a verification error
 */
export const parseRecordPath = (path: string): Result<RecordPathParts, SpaceRepoVerificationError> => {
	const slash = path.indexOf('/');
	if (slash === -1 || path.indexOf('/', slash + 1) !== -1) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid record path: ${path}`) };
	}

	const collection = path.slice(0, slash);
	const rkey = path.slice(slash + 1);

	if (!isNsid(collection)) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid NSID in record path: ${path}`) };
	}

	if (!isRecordKey(rkey)) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`invalid record key in record path: ${path}`),
		};
	}

	return { ok: true, value: { collection, rkey } };
};

/**
 * formats the element string a record contributes to a space repository's `LtHash`.
 *
 * @param collection record collection NSID
 * @param rkey record key
 * @param cid record CID or CID string
 * @returns formatted `{collection}/{rkey}/{cid}` element
 */
export const formatSetHashElement = (
	collection: Nsid,
	rkey: RecordKey,
	cid: CID.Cid | string,
): `${Nsid}/${RecordKey}/${string}` => {
	const cidStr = typeof cid === 'string' ? cid : CID.toString(cid);
	return `${collection}/${rkey}/${cidStr}`;
};

/**
 * homomorphic set hash (`LtHash`) for AT Protocol space repositories.
 *
 * each element expands via BLAKE3 XOF to 1024 little-endian `u16` lanes summed modulo `2^16`. addition and
 * subtraction commute, so the state depends only on the current multiset of elements.
 */
export class LtHash {
	readonly #bytes: Uint8Array<ArrayBuffer>;

	/**
	 * creates an `LtHash`, optionally initialized from an existing 2048-byte state copy.
	 *
	 * @param state optional 2048-byte state buffer (copied, not aliased)
	 * @throws {TypeError} if `state` is provided and not 2048 bytes long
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
	 * creates an empty (all-zero) `LtHash`.
	 *
	 * @returns new empty `LtHash`
	 */
	static empty(): LtHash {
		return new LtHash();
	}

	/**
	 * creates an `LtHash` from a persisted 2048-byte state, or an empty hash if `state` is nullish.
	 *
	 * @param state optional 2048-byte state buffer (copied, not aliased)
	 * @returns new `LtHash`
	 * @throws {TypeError} if `state` is provided and not 2048 bytes long
	 */
	static fromState(state: Uint8Array | null | undefined): LtHash {
		return new LtHash(state);
	}

	/**
	 * returns an independent copy of this `LtHash`.
	 *
	 * @returns cloned `LtHash`
	 */
	clone(): LtHash {
		return new LtHash(this.#bytes);
	}

	/**
	 * adds an arbitrary element string to the set hash.
	 *
	 * @param element UTF-8 element string
	 * @returns `this` for chaining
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
	 * removes an arbitrary element string from the set hash.
	 *
	 * @param element UTF-8 element string
	 * @returns `this` for chaining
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
	 * adds a record entry (`{collection}/{rkey}/{cid}`) to the set hash.
	 *
	 * @param collection record collection NSID
	 * @param rkey record key
	 * @param cid record CID or CID string
	 * @returns `this` for chaining
	 */
	addRecord(collection: Nsid, rkey: RecordKey, cid: CID.Cid | string): this {
		return this.add(formatSetHashElement(collection, rkey, cid));
	}

	/**
	 * removes a record entry (`{collection}/{rkey}/{cid}`) from the set hash.
	 *
	 * @param collection record collection NSID
	 * @param rkey record key
	 * @param cid record CID or CID string
	 * @returns `this` for chaining
	 */
	removeRecord(collection: Nsid, rkey: RecordKey, cid: CID.Cid | string): this {
		return this.remove(formatSetHashElement(collection, rkey, cid));
	}

	/**
	 * applies a create, update, or delete operation to the set hash.
	 *
	 * @param op repository operation
	 * @returns `this` for chaining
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
	 * applies an iterable of repository operations to the set hash.
	 *
	 * @param ops repository operations
	 * @returns `this` for chaining
	 */
	applyOps(ops: Iterable<SpaceRepoOp>): this {
		for (const op of ops) {
			this.applyOp(op);
		}
		return this;
	}

	/**
	 * returns a fresh 2048-byte copy of the internal state for persistence.
	 *
	 * @returns 2048-byte state copy
	 */
	state(): Uint8Array<ArrayBuffer> {
		return this.#bytes.slice();
	}

	/**
	 * computes the 32-byte SHA-256 digest of the current state asynchronously via WebCrypto.
	 *
	 * @returns 32-byte SHA-256 digest
	 */
	digest(): Promise<Uint8Array<ArrayBuffer>> {
		return toSha256(this.#bytes);
	}

	/**
	 * computes the 32-byte SHA-256 digest of the current state synchronously.
	 *
	 * @returns 32-byte SHA-256 digest
	 */
	digestSync(): Uint8Array<ArrayBuffer> {
		return toSha256Sync(this.#bytes);
	}

	/**
	 * checks whether the state is all zeroes (empty set).
	 *
	 * @returns `true` if all 2048 state bytes are zero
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
	 * checks whether another `LtHash` has the exact same 2048-byte state.
	 *
	 * @param other `LtHash` to compare against
	 * @returns `true` if states are byte-for-byte equal
	 */
	equals(other: LtHash): boolean {
		return equals(this.#bytes, other.#bytes);
	}

	/**
	 * checks whether this `LtHash`'s SHA-256 digest matches `digest` (e.g. a commit's `data` field).
	 *
	 * @param digest 32-byte SHA-256 digest to compare against
	 * @returns `true` if the digests are byte-for-byte equal
	 */
	matchesDigest(digest: Uint8Array): boolean {
		return equals(this.digestSync(), digest);
	}
}
