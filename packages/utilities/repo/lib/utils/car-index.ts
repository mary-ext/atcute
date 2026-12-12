import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { toSha256Sync } from '@atcute/uint8array';

import { BlockMismatchError } from '../errors.ts';

import { CidMap } from './cid-map.ts';
import { hashCidWords, readCidU32 } from './cid-set.ts';

const INITIAL_CAPACITY = 32;
const thresholdFor = (capacity: number): number => ((capacity * 7) / 10) | 0;

/** maximum CAR buffer length indexable with 32-bit offsets (`4 GiB - 1`) @internal */
export const CAR_INDEX_MAX_BYTES = 0xffff_ffff;

/** read-only block lookup over an indexed CAR archive @internal */
export interface CarBlockLookup {
	readonly size: number;
	getBytes(cidBytes: Uint8Array): Uint8Array | null;
	getCarEntry(cidBytes: Uint8Array): CarEntry | undefined;
	rawEntries(): IterableIterator<[cid: Uint8Array, bytes: Uint8Array]>;
}

/**
 * unwraps a Node `Buffer` (or other `Uint8Array` subclass) to a plain `Uint8Array` view so `.subarray()`
 * avoids subclass wrapper allocations
 *
 * @param buf input byte buffer
 * @returns plain `Uint8Array` view over the same bytes
 * @internal
 */
export const toPlainUint8Array = (buf: Uint8Array): Uint8Array => {
	return buf.constructor === Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
};

/**
 * indexes a CAR v1 archive into a read-only {@link CarBlockLookup}, using {@link CarBlockIndex} for archives up
 * to 4 GiB and falling back to {@link CidMap} above that limit
 *
 * @param buf CAR archive bytes
 * @param options reader options
 * @returns CAR root CIDs, block lookup, and total block count (including duplicates)
 * @internal
 */
export const openCarLookup = (
	buf: Uint8Array,
	options?: { verifyBlocks?: boolean },
): { roots: CidLink[]; lookup: CarBlockLookup; blockCount: number } => {
	const plain = toPlainUint8Array(buf);
	if (plain.byteLength <= CAR_INDEX_MAX_BYTES) {
		const { roots, index, blockCount } = CarBlockIndex.fromCar(plain, options);
		return { roots, lookup: index, blockCount };
	}

	const car = CAR.fromUint8Array(plain, options);
	const map = new CidMap<CarEntry>();
	let blockCount = 0;

	try {
		for (const entry of car) {
			map.set(entry.cid.bytes, entry);
			blockCount++;
		}
	} catch (err) {
		if (err instanceof CAR.CarBlockMismatchError) {
			throw new BlockMismatchError(err.cid, err.actual);
		}
		throw err;
	}

	return {
		roots: car.roots,
		lookup: {
			get size() {
				return map.size;
			},
			getBytes: (cidBytes) => map.get(cidBytes)?.bytes ?? null,
			getCarEntry: (cidBytes) => map.get(cidBytes),
			*rawEntries() {
				for (const [cid, entry] of map.rawEntries()) {
					yield [cid, entry.bytes];
				}
			},
		},
		blockCount,
	};
};

/**
 * flat open-addressed offset index over an in-memory CAR archive (`byteLength <= CAR_INDEX_MAX_BYTES`).
 *
 * stores 3 `uint32` words per slot (`cidStart`, `bytesEnd`, `(hash & ~7) | (varintLen - 1)`) so indexing
 * millions of CAR blocks retains zero per-block JS heap objects.
 *
 * @internal
 */
export class CarBlockIndex {
	readonly #buf: Uint8Array;
	#table: Uint32Array;
	#mask: number;
	#threshold: number;
	#size = 0;
	#seed = (Math.random() * 0x100000000) >>> 0;

	/**
	 * creates a new CAR block index over `buf`
	 *
	 * @param buf plain `Uint8Array` holding the CAR archive (`byteLength <= CAR_INDEX_MAX_BYTES`)
	 * @param expectedEntries optional block count hint; defaults to a conservative estimate from
	 *   `buf.byteLength`
	 */
	constructor(buf: Uint8Array, expectedEntries: number = Math.min(1 << 22, buf.byteLength >>> 8)) {
		this.#buf = buf;

		let cap = INITIAL_CAPACITY;
		while (thresholdFor(cap) < expectedEntries) {
			cap <<= 1;
		}

		this.#mask = cap - 1;
		this.#threshold = thresholdFor(cap);
		this.#table = new Uint32Array(cap * 3);
	}

	/**
	 * parses and indexes a CAR v1 archive (`buf.byteLength <= CAR_INDEX_MAX_BYTES`) without allocating
	 * per-block `CarEntry` or `Cid` objects during the scan
	 *
	 * @param buf CAR archive bytes
	 * @param options verification options
	 * @returns CAR roots, populated index, and total block count (including duplicates)
	 * @throws {RangeError} if the buffer exceeds `CAR_INDEX_MAX_BYTES` or has malformed CAR/CID framing
	 * @throws {BlockMismatchError} if `verifyBlocks` is true and a block fails hash verification
	 */
	static fromCar(
		buf: Uint8Array,
		options?: { verifyBlocks?: boolean },
	): { roots: CidLink[]; index: CarBlockIndex; blockCount: number } {
		const plain = toPlainUint8Array(buf);
		if (plain.byteLength > CAR_INDEX_MAX_BYTES) {
			throw new RangeError(`car archive exceeds 32-bit index limit; bytes=${plain.byteLength}`);
		}

		const verifyBlocks = options?.verifyBlocks ?? true;
		const car = CAR.fromUint8Array(plain, { verifyBlocks: false });
		const index = new CarBlockIndex(plain);

		let pos = car.header.headerEnd;
		const end = plain.length;
		let blockCount = 0;

		while (pos < end) {
			const entryStart = pos;
			const entryLength = readCarVarint(plain, pos, end);
			pos = readVarintEnd;

			if (entryLength < 36) {
				throw new RangeError(`invalid car block; length=${entryLength}`);
			}

			const cidStart = pos;
			const bytesStart = cidStart + 36;
			if (bytesStart > end) {
				throw new RangeError('unexpected end of data');
			}

			const version = plain[cidStart]!;
			const codec = plain[cidStart + 1]!;
			const digestType = plain[cidStart + 2]!;
			const digestSize = plain[cidStart + 3]!;

			if (version !== CID.CID_VERSION) {
				throw new RangeError(`incorrect cid version (got v${version})`);
			}
			if (codec !== CID.CODEC_DCBOR && codec !== CID.CODEC_RAW) {
				throw new RangeError(`incorrect cid codec (got 0x${codec.toString(16)})`);
			}
			if (digestType !== CID.HASH_SHA256) {
				throw new RangeError(`incorrect cid digest type (got 0x${digestType.toString(16)})`);
			}
			if (digestSize !== 32) {
				throw new RangeError(`incorrect cid digest size (got ${digestSize})`);
			}

			const bytesEnd = cidStart + entryLength;
			if (bytesEnd > end) {
				throw new RangeError('unexpected end of data');
			}

			if (verifyBlocks) {
				verifyCarBlock(plain, cidStart, bytesStart, bytesEnd, codec);
			}

			index.add(entryStart, cidStart, bytesEnd);
			blockCount++;
			pos = bytesEnd;
		}

		return { roots: car.roots, index, blockCount };
	}

	/** number of distinct blocks indexed */
	get size(): number {
		return this.#size;
	}

	/**
	 * records a CAR block's byte offsets in the archive (last write wins on duplicate CIDs)
	 *
	 * @param entryStart byte offset where the block length varint starts
	 * @param cidStart byte offset where the 36-byte CID starts (must be > 0)
	 * @param bytesEnd byte offset where the block payload ends
	 */
	add(entryStart: number, cidStart: number, bytesEnd: number): void {
		if (this.#size >= this.#threshold) {
			this.#grow();
		}

		const buf = this.#buf;
		const h = hashAt(buf, cidStart, this.#seed);
		const tag = (h & 0xffff_fff8) >>> 0;
		// `@atcute/car` bounds block length varints to 1..8 bytes, so `cidStart - entryStart - 1` fits in 3 bits
		const meta = (tag | ((cidStart - entryStart - 1) & 7)) >>> 0;

		const mask = this.#mask;
		const table = this.#table;
		let slot = (h >>> 3) & mask;

		while (true) {
			const off = slot * 3;
			const existingCidStart = table[off]!;
			if (existingCidStart === 0) {
				table[off] = cidStart;
				table[off + 1] = bytesEnd;
				table[off + 2] = meta;
				this.#size++;
				return;
			}

			if ((table[off + 2]! & 0xffff_fff8) >>> 0 === tag && cidEquals(buf, existingCidStart, buf, cidStart)) {
				table[off] = cidStart;
				table[off + 1] = bytesEnd;
				table[off + 2] = meta;
				return;
			}

			slot = (slot + 1) & mask;
		}
	}

	/**
	 * checks whether a raw 36-byte CID is present in the index
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if present
	 */
	has(cid: Uint8Array): boolean {
		return this.#findSlot(cid) >= 0;
	}

	/**
	 * returns a subarray view of the block payload for a raw 36-byte CID, or null if absent
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns block bytes subarray, or null if absent
	 */
	getBytes(cid: Uint8Array): Uint8Array | null {
		const slot = this.#findSlot(cid);
		if (slot < 0) {
			return null;
		}

		const off = slot * 3;
		const cidStart = this.#table[off]!;
		const bytesEnd = this.#table[off + 1]!;
		return this.#buf.subarray(cidStart + 36, bytesEnd);
	}

	/**
	 * reconstructs a full {@link CarEntry} for a raw 36-byte CID, or undefined if absent
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns reconstructed CAR entry, or undefined if absent
	 */
	getCarEntry(cid: Uint8Array): CarEntry | undefined {
		const slot = this.#findSlot(cid);
		if (slot < 0) {
			return undefined;
		}

		const table = this.#table;
		const off = slot * 3;
		const cidStart = table[off]!;
		const bytesEnd = table[off + 1]!;
		const varintLen = (table[off + 2]! & 7) + 1;

		const buf = this.#buf;
		const entryStart = cidStart - varintLen;
		const cidEnd = cidStart + 36;
		const cidBytes = buf.subarray(cidStart, cidEnd);

		const decodedCid: CID.Cid = {
			version: cidBytes[0]!,
			codec: cidBytes[1]!,
			digest: {
				codec: cidBytes[2]!,
				contents: cidBytes.subarray(4, 36),
			},
			bytes: cidBytes,
		};

		return {
			cid: decodedCid,
			bytes: buf.subarray(cidEnd, bytesEnd),
			entryStart,
			entryEnd: bytesEnd,
			cidStart,
			cidEnd,
			bytesStart: cidEnd,
			bytesEnd,
		};
	}

	/** iterates over indexed blocks as `[rawCidBytes, blockBytes]` subarrays */
	*rawEntries(): Generator<[cid: Uint8Array, bytes: Uint8Array]> {
		const buf = this.#buf;
		const table = this.#table;
		const total = (this.#mask + 1) * 3;

		for (let off = 0; off < total; off += 3) {
			const cidStart = table[off]!;
			if (cidStart !== 0) {
				const cidEnd = cidStart + 36;
				yield [buf.subarray(cidStart, cidEnd), buf.subarray(cidEnd, table[off + 1])];
			}
		}
	}

	/** iterates over indexed raw 36-byte CID subarrays without allocating payload views */
	*rawCids(): Generator<Uint8Array> {
		const buf = this.#buf;
		const table = this.#table;
		const total = (this.#mask + 1) * 3;

		for (let off = 0; off < total; off += 3) {
			const cidStart = table[off]!;
			if (cidStart !== 0) {
				yield buf.subarray(cidStart, cidStart + 36);
			}
		}
	}

	#findSlot(cid: Uint8Array): number {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		if (this.#size === 0) {
			return -1;
		}

		const buf = this.#buf;
		const h = hashAt(cid, 0, this.#seed);
		const tag = (h & 0xffff_fff8) >>> 0;
		const mask = this.#mask;
		const table = this.#table;
		let slot = (h >>> 3) & mask;

		while (true) {
			const off = slot * 3;
			const cidStart = table[off]!;
			if (cidStart === 0) {
				return -1;
			}

			if ((table[off + 2]! & 0xffff_fff8) >>> 0 === tag && cidEquals(buf, cidStart, cid, 0)) {
				return slot;
			}

			slot = (slot + 1) & mask;
		}
	}

	#grow(): void {
		const oldCap = this.#mask + 1;
		const oldTable = this.#table;
		const newCap = oldCap << 1;
		const newMask = newCap - 1;
		const newTable = new Uint32Array(newCap * 3);

		for (let i = 0; i < oldCap; i++) {
			const oldOff = i * 3;
			const cidStart = oldTable[oldOff]!;
			if (cidStart === 0) {
				continue;
			}

			const bytesEnd = oldTable[oldOff + 1]!;
			const meta = oldTable[oldOff + 2]!;

			let slot = (meta >>> 3) & newMask;
			while (newTable[slot * 3] !== 0) {
				slot = (slot + 1) & newMask;
			}

			const newOff = slot * 3;
			newTable[newOff] = cidStart;
			newTable[newOff + 1] = bytesEnd;
			newTable[newOff + 2] = meta;
		}

		this.#mask = newMask;
		this.#threshold = thresholdFor(newCap);
		this.#table = newTable;
	}
}

const hashAt = (buf: Uint8Array, off: number, seed: number): number => {
	return hashCidWords(
		readCidU32(buf, off),
		readCidU32(buf, off + 4),
		readCidU32(buf, off + 8),
		readCidU32(buf, off + 12),
		readCidU32(buf, off + 16),
		readCidU32(buf, off + 20),
		readCidU32(buf, off + 24),
		readCidU32(buf, off + 28),
		readCidU32(buf, off + 32),
		seed,
	);
};

const cidEquals = (a: Uint8Array, offA: number, b: Uint8Array, offB: number): boolean => {
	for (let i = 4; i < 36; i++) {
		if (a[offA + i] !== b[offB + i]) {
			return false;
		}
	}

	return (
		a[offA] === b[offB] &&
		a[offA + 1] === b[offB + 1] &&
		a[offA + 2] === b[offB + 2] &&
		a[offA + 3] === b[offB + 3]
	);
};

// end offset set by `readCarVarint` to avoid allocating a `{ value, nextOffset }` object per block
let readVarintEnd = 0;

// minimal unsigned LEB128 varint up to 8 bytes (matching `@atcute/varint`)
const readCarVarint = (buf: Uint8Array, pos: number, end: number): number => {
	let b = buf[pos++]!;
	if (b < 0x80) {
		readVarintEnd = pos;
		return b;
	}

	let value = b & 0x7f;
	let mult = 128;

	for (let count = 1; ; count++) {
		if (pos >= end) {
			throw new RangeError('unexpected end of data');
		}

		b = buf[pos++]!;
		if (b < 0x80) {
			if (b === 0) {
				throw new RangeError('non-minimal varint');
			}
			if (count === 7 && b > 0x0f) {
				throw new RangeError('varint exceeds maximum safe integer');
			}
			readVarintEnd = pos;
			return value + b * mult;
		}

		if (count === 7) {
			throw new RangeError(pos >= end ? 'unexpected end of data' : 'varint too long');
		}

		value += (b & 0x7f) * mult;
		mult *= 128;
	}
};

const verifyCarBlock = (
	buf: Uint8Array,
	cidStart: number,
	bytesStart: number,
	bytesEnd: number,
	codec: typeof CID.CODEC_DCBOR | typeof CID.CODEC_RAW,
): void => {
	const actual = toSha256Sync(buf.subarray(bytesStart, bytesEnd));
	for (let i = 0; i < 32; i++) {
		if (actual[i] !== buf[cidStart + 4 + i]) {
			const expectedStr = CID.toString(CID.decode(buf.subarray(cidStart, bytesStart)));
			const actualStr = CID.toString(CID.fromDigest(codec, actual));
			throw new BlockMismatchError(expectedStr, actualStr);
		}
	}
};
