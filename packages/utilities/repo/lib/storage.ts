import type { CarBlock } from '@atcute/car';
import * as CAR from '@atcute/car';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { toSha256Sync } from '@atcute/uint8array';

import { BlockMismatchError, RepoError } from './errors.ts';
import { CidMap } from './utils/cid-map.ts';

/** synchronous read-only block source keyed by {@link CidLink} */
export interface SyncBlockSource {
	/**
	 * retrieves raw block bytes for a CID, or null if absent
	 *
	 * @param cid CID link of the block to fetch
	 * @returns raw block bytes, or null if not found
	 */
	get(cid: CidLink): Uint8Array | null;
}

/** asynchronous read-only block source keyed by {@link CidLink} */
export interface AsyncBlockSource {
	/**
	 * retrieves raw block bytes for a CID, or null if absent
	 *
	 * @param cid CID link of the block to fetch
	 * @returns raw block bytes, or null if not found
	 */
	get(cid: CidLink): Promise<Uint8Array | null>;

	/**
	 * optional batch read returning blocks in the same positional order as `cids` (`null` for missing entries)
	 *
	 * @param cids CID links to fetch
	 * @returns positional array of raw block bytes or null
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
 * validates that a CID link refers to a 36-byte CIDv1 SHA-256 DAG-CBOR (`0x71`) block and returns its raw
 * bytes
 *
 * @param cid CID link to validate
 * @returns raw 36-byte CID buffer
 * @throws {RepoError} if the CID is not a valid 36-byte DAG-CBOR CIDv1 SHA-256
 * @internal
 */
export const assertDagCborCid = (cid: CidLink): Uint8Array => {
	return validateCidBytes(cid, true);
};

/**
 * verifies that raw block bytes hash to the given CID
 *
 * @param cid expected CID link
 * @param bytes raw block bytes
 * @throws {RepoError} if the CID header is invalid
 * @throws {BlockMismatchError} if the SHA-256 digest of `bytes` does not match `cid`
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

/**
 * in-memory block map backed by raw-byte {@link CidMap}. implements both {@link SyncBlockSource} (for
 * synchronous MST operations) and `Iterable<CarBlock>` (for direct CAR serialization without base32 churn).
 */
export class BlockMap implements SyncBlockSource, Iterable<CarBlock> {
	#map = new CidMap<Uint8Array>();

	/**
	 * creates a new block map, optionally pre-populated from an iterable of `[cid, bytes]` pairs
	 *
	 * @param blocks optional initial `[cid, bytes]` entries
	 */
	constructor(blocks?: Iterable<[CidLink, Uint8Array]>) {
		if (blocks !== undefined) {
			for (const [cid, bytes] of blocks) {
				this.set(cid, bytes);
			}
		}
	}

	/**
	 * decodes a CAR archive into root CIDs and a {@link BlockMap}
	 *
	 * @param carBytes CAR archive bytes
	 * @param options optional reader options (`verifyBlocks` defaults to `true`)
	 * @returns root CIDs and populated {@link BlockMap}
	 */
	static fromCar(
		carBytes: Uint8Array,
		options?: { verifyBlocks?: boolean },
	): { roots: CidLink[]; blocks: BlockMap } {
		const car = CAR.fromUint8Array(carBytes, options);
		const blocks = new BlockMap();

		for (const entry of car) {
			blocks.#map.set(entry.cid.bytes, entry.bytes);
		}

		return {
			roots: car.roots,
			blocks,
		};
	}

	/** number of blocks stored in the map */
	get size(): number {
		return this.#map.size;
	}

	/**
	 * retrieves raw block bytes for a CID, or null if absent
	 *
	 * @param cid CID link to look up
	 * @returns raw block bytes, or null if not found
	 */
	get(cid: CidLink): Uint8Array | null {
		return this.#map.get(CID.toLinkBytes(cid)) ?? null;
	}

	/**
	 * checks whether a block exists in the map
	 *
	 * @param cid CID link to check
	 * @returns true if present, false otherwise
	 */
	has(cid: CidLink): boolean {
		return this.#map.has(CID.toLinkBytes(cid));
	}

	/**
	 * stores raw block bytes under a CID
	 *
	 * @param cid CID link for the block
	 * @param bytes raw block bytes
	 * @returns this block map
	 */
	set(cid: CidLink, bytes: Uint8Array): this {
		this.#map.set(CID.toLinkBytes(cid), bytes);
		return this;
	}

	/**
	 * removes a block from the map
	 *
	 * @param cid CID link to remove
	 * @returns true if the block existed and was removed, false otherwise
	 */
	delete(cid: CidLink): boolean {
		return this.#map.delete(CID.toLinkBytes(cid));
	}

	/** removes all blocks from the map */
	clear(): void {
		this.#map.clear();
	}

	/**
	 * iterates over `[cid, bytes]` entries without base32 encoding
	 *
	 * @returns iterator of `[cid, bytes]` tuples
	 */
	*entries(): IterableIterator<[cid: CidLink, bytes: Uint8Array]> {
		for (const [rawCid, bytes] of this.#map.rawEntries()) {
			yield [new CID.CidLinkWrapper(rawCid), bytes];
		}
	}

	/**
	 * iterates over stored CID links without base32 encoding
	 *
	 * @returns iterator of CID links
	 */
	*cids(): IterableIterator<CidLink> {
		for (const [rawCid] of this.#map.rawEntries()) {
			yield new CID.CidLinkWrapper(rawCid);
		}
	}

	/**
	 * yields `{ cid, data }` entries directly consumable by `@atcute/car` writers
	 *
	 * @returns iterator of {@link CarBlock}
	 */
	*[Symbol.iterator](): IterableIterator<CarBlock> {
		for (const [rawCid, data] of this.#map.rawEntries()) {
			yield { cid: rawCid, data };
		}
	}
}
