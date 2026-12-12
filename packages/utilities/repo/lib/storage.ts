import type { CarBlock } from '@atcute/car';
import * as CAR from '@atcute/car';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { toSha256Sync } from '@atcute/uint8array';

import { BlockMismatchError, RepoError } from './errors.ts';
import {
	CAR_INDEX_MAX_BYTES,
	CarBlockIndex,
	type CarBlockLookup,
	toPlainUint8Array,
} from './utils/car-index.ts';
import { CidMap } from './utils/cid-map.ts';
import type { CidSet } from './utils/cid-set.ts';

/** synchronous read-only block source */
export interface SyncBlockSource {
	/**
	 * retrieves block bytes for a CID
	 *
	 * @param cid block CID
	 * @returns block bytes, or null if not found
	 */
	get(cid: CidLink): Uint8Array | null;
}

/** asynchronous read-only block source */
export interface AsyncBlockSource {
	/**
	 * retrieves block bytes for a CID
	 *
	 * @param cid block CID
	 * @returns block bytes, or null if not found
	 */
	get(cid: CidLink): Promise<Uint8Array | null>;

	/**
	 * retrieves block bytes for multiple CIDs in positional order
	 *
	 * @param cids block CIDs
	 * @returns positional array of block bytes or null
	 */
	getMany?(cids: readonly CidLink[]): Promise<(Uint8Array | null)[]>;
}

const validateCidBytes = (cid: CidLink, requireDagCbor: boolean): Uint8Array => {
	const raw = CID.toLinkBytes(cid);
	if (raw.length !== 36) {
		throw new RepoError(`invalid cid length; expected=36; got=${raw.length}`);
	}

	if (raw[0] !== CID.CID_VERSION) {
		throw new RepoError(`incorrect cid version; expected=1; got=${raw[0]}`);
	}

	const codec = raw[1]!;
	if (requireDagCbor) {
		if (codec !== CID.CODEC_DCBOR) {
			throw new RepoError(`expected dag-cbor cid (0x71); got=0x${codec.toString(16)}; cid=${cid.$link}`);
		}
	} else if (codec !== CID.CODEC_DCBOR && codec !== CID.CODEC_RAW) {
		throw new RepoError(`incorrect cid codec; got=0x${codec.toString(16)}; cid=${cid.$link}`);
	}

	if (raw[2] !== CID.HASH_SHA256 || raw[3] !== 32) {
		throw new RepoError(`unsupported cid digest; cid=${cid.$link}`);
	}

	return raw;
};

/**
 * validates that a CID link is a 36-byte SHA-256 DAG-CBOR CIDv1 and returns its raw bytes
 *
 * @param cid CID link to validate
 * @returns raw 36-byte CID
 * @throws {RepoError} if the CID is invalid
 * @internal
 */
export const assertDagCborCid = (cid: CidLink): Uint8Array => {
	return validateCidBytes(cid, true);
};

/**
 * verifies that block bytes match their CID
 *
 * @param cid expected CID
 * @param bytes block bytes
 * @throws {RepoError} if the CID is not a SHA-256 `dag-cbor` or `raw` CIDv1
 * @throws {BlockMismatchError} if the bytes do not match the CID
 */
export const verifyBlockBytes = (cid: CidLink, bytes: Uint8Array): void => {
	const raw = validateCidBytes(cid, false);
	const codec = raw[1] === CID.CODEC_DCBOR ? CID.CODEC_DCBOR : CID.CODEC_RAW;

	const actual = toSha256Sync(bytes);
	for (let i = 0; i < 32; i++) {
		if (actual[i] !== raw[4 + i]) {
			throw new BlockMismatchError(cid.$link, CID.toString(CID.fromDigest(codec, actual)));
		}
	}
};

/** in-memory block map */
export class BlockMap implements SyncBlockSource, Iterable<[cid: CidLink, bytes: Uint8Array]> {
	// optional compact offset index when created via `BlockMap.fromCar`
	#base: CarBlockIndex | null = null;
	// direct storage when `#base === null`, or mutations/tombstones (`null`) layered over `#base`
	#map = new CidMap<Uint8Array | null>();
	#size = 0;

	/**
	 * creates a block map
	 *
	 * @param blocks initial `[cid, bytes]` entries
	 */
	constructor(blocks?: Iterable<[CidLink, Uint8Array]>) {
		if (blocks === undefined) {
			return;
		}

		if (blocks instanceof BlockMap) {
			this.#base = blocks.#base;
			this.#size = blocks.#size;
			for (const [rawCid, bytes] of blocks.#map.rawEntries()) {
				this.#map.set(rawCid, bytes);
			}
			return;
		}

		for (const [cid, bytes] of blocks) {
			this.set(cid, bytes);
		}
	}

	/**
	 * decodes a CAR v1 buffer into root CIDs and a block map
	 *
	 * @param carBytes CAR v1 bytes
	 * @param options reader options
	 * @returns root CIDs and block map
	 * @throws {BlockMismatchError} if a block does not match its CID
	 */
	static fromCar(
		carBytes: Uint8Array,
		options?: {
			/**
			 * verify each block against its CID
			 *
			 * @default true
			 */
			verifyBlocks?: boolean;
		},
	): { roots: CidLink[]; blocks: BlockMap } {
		const plain = toPlainUint8Array(carBytes);
		const blocks = new BlockMap();

		if (plain.byteLength <= CAR_INDEX_MAX_BYTES) {
			const { roots, index } = CarBlockIndex.fromCar(plain, options);
			blocks.#base = index;
			blocks.#size = index.size;
			return { roots, blocks };
		}

		const car = CAR.fromUint8Array(plain, options);
		try {
			for (const entry of car) {
				blocks.#setRaw(entry.cid.bytes, entry.bytes);
			}
		} catch (err) {
			if (err instanceof CAR.CarBlockMismatchError) {
				throw new BlockMismatchError(err.cid, err.actual);
			}
			throw err;
		}

		return {
			roots: car.roots,
			blocks,
		};
	}

	/**
	 * wraps an already-indexed {@link CarBlockLookup} into a {@link BlockMap} without copying
	 *
	 * @param lookup indexed CAR block lookup
	 * @returns block map backed by `lookup`
	 * @internal
	 */
	static _fromCarLookup(lookup: CarBlockLookup): BlockMap {
		const blocks = new BlockMap();
		if (lookup instanceof CarBlockIndex) {
			blocks.#base = lookup;
			blocks.#size = lookup.size;
			return blocks;
		}

		for (const [rawCid, bytes] of lookup.rawEntries()) {
			blocks.#setRaw(rawCid, bytes);
		}
		return blocks;
	}

	/**
	 * builds a {@link BlockMap} containing only the blocks in `lookup` whose raw CIDs appear in `keep`
	 *
	 * @param lookup indexed CAR block lookup
	 * @param keep set of raw 36-byte CIDs to retain
	 * @returns filtered block map
	 * @internal
	 */
	static _fromFilteredCarLookup(lookup: CarBlockLookup, keep: CidSet): BlockMap {
		const blocks = new BlockMap();
		for (const [rawCid, bytes] of lookup.rawEntries()) {
			if (keep.has(rawCid)) {
				blocks.#setRaw(rawCid, bytes);
			}
		}
		return blocks;
	}

	/** number of stored blocks */
	get size(): number {
		return this.#size;
	}

	/**
	 * retrieves block bytes for a CID
	 *
	 * @param cid block CID
	 * @returns block bytes, or null if not found
	 */
	get(cid: CidLink): Uint8Array | null {
		return this._getRaw(CID.toLinkBytes(cid));
	}

	/**
	 * retrieves block bytes for raw CID bytes
	 *
	 * @param raw raw CID bytes
	 * @returns block bytes, or null if not found
	 * @internal
	 */
	_getRaw(raw: Uint8Array): Uint8Array | null {
		if (this.#map.size > 0) {
			const overlay = this.#map.get(raw);
			if (overlay !== undefined) {
				return overlay;
			}
		}

		return this.#base !== null ? this.#base.getBytes(raw) : null;
	}

	/**
	 * checks whether a block exists in the map
	 *
	 * @param cid block CID
	 * @returns true if present
	 */
	has(cid: CidLink): boolean {
		const raw = CID.toLinkBytes(cid);
		if (this.#map.size > 0) {
			const overlay = this.#map.get(raw);
			if (overlay !== undefined) {
				return overlay !== null;
			}
		}

		return this.#base !== null ? this.#base.has(raw) : false;
	}

	/**
	 * stores block bytes under a CID
	 *
	 * @param cid block CID
	 * @param bytes block bytes
	 * @returns this block map
	 */
	set(cid: CidLink, bytes: Uint8Array): this {
		this.#setRaw(CID.toLinkBytes(cid), bytes);
		return this;
	}

	/**
	 * removes a block from the map
	 *
	 * @param cid block CID
	 * @returns true if removed
	 */
	delete(cid: CidLink): boolean {
		const raw = CID.toLinkBytes(cid);
		if (this.#base === null) {
			const removed = this.#map.delete(raw);
			if (removed) {
				this.#size--;
			}
			return removed;
		}

		const overlay = this.#map.get(raw);
		if (overlay === null) {
			return false;
		}

		const inBase = this.#base.has(raw);
		if (overlay === undefined && !inBase) {
			return false;
		}

		if (inBase) {
			this.#map.set(raw, null);
		} else {
			this.#map.delete(raw);
		}

		this.#size--;
		if (this.#size === 0) {
			this.#base = null;
			this.#map.clear();
		}
		return true;
	}

	/** removes all blocks */
	clear(): void {
		this.#base = null;
		this.#map.clear();
		this.#size = 0;
	}

	/**
	 * iterates over `[cid, bytes]` entries
	 *
	 * @returns iterator of `[cid, bytes]` tuples
	 */
	*entries(): IterableIterator<[cid: CidLink, bytes: Uint8Array]> {
		for (const [rawCid, bytes] of this.#rawEntries()) {
			yield [new CID.CidLinkWrapper(rawCid), bytes];
		}
	}

	/**
	 * iterates over stored CID links
	 *
	 * @returns iterator of CID links
	 */
	*cids(): IterableIterator<CidLink> {
		if (this.#base !== null) {
			const hasOverlay = this.#map.size > 0;
			for (const rawCid of this.#base.rawCids()) {
				if (hasOverlay && this.#map.has(rawCid)) {
					continue;
				}
				yield new CID.CidLinkWrapper(rawCid);
			}
		}

		for (const [rawCid, bytes] of this.#map.rawEntries()) {
			if (bytes !== null) {
				yield new CID.CidLinkWrapper(rawCid);
			}
		}
	}

	/**
	 * iterates over stored blocks as {@link CarBlock} entries
	 *
	 * @returns iterator of {@link CarBlock}
	 */
	*carBlocks(): IterableIterator<CarBlock> {
		for (const [cid, data] of this.#rawEntries()) {
			yield { cid, data };
		}
	}

	/**
	 * serializes the blocks in this map into a CAR v1 buffer
	 *
	 * @param roots root CIDs for the CAR header
	 * @returns serialized CAR v1 bytes
	 */
	toCar(roots: readonly CidLink[]): Uint8Array<ArrayBuffer> {
		return CAR.writeCar(roots, this.carBlocks());
	}

	/**
	 * iterates over `[cid, bytes]` entries
	 *
	 * @returns iterator of `[cid, bytes]` tuples
	 */
	[Symbol.iterator](): IterableIterator<[cid: CidLink, bytes: Uint8Array]> {
		return this.entries();
	}

	#setRaw(rawCid: Uint8Array, bytes: Uint8Array): void {
		if (this.#base === null) {
			const prevSize = this.#map.size;
			this.#map.set(rawCid, bytes);
			this.#size += this.#map.size - prevSize;
			return;
		}

		const overlay = this.#map.get(rawCid);
		if (overlay === undefined) {
			if (!this.#base.has(rawCid)) {
				this.#size++;
			}
		} else if (overlay === null) {
			this.#size++;
		}

		this.#map.set(rawCid, bytes);
	}

	/**
	 * iterates over `[rawCid, bytes]` entries without wrapping CID links
	 *
	 * @returns iterator of `[rawCid, bytes]` tuples
	 * @internal
	 */
	_rawEntries(): IterableIterator<[rawCid: Uint8Array, bytes: Uint8Array]> {
		return this.#rawEntries();
	}

	*#rawEntries(): IterableIterator<[rawCid: Uint8Array, bytes: Uint8Array]> {
		if (this.#base !== null) {
			const hasOverlay = this.#map.size > 0;
			for (const entry of this.#base.rawEntries()) {
				if (hasOverlay && this.#map.has(entry[0])) {
					continue;
				}
				yield entry;
			}
		}

		for (const [rawCid, bytes] of this.#map.rawEntries()) {
			if (bytes !== null) {
				yield [rawCid, bytes];
			}
		}
	}
}
