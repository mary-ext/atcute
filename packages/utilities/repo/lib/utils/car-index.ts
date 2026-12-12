import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { toSha256Sync } from '@atcute/uint8array';

import { BlockMismatchError } from '../errors.ts';

import { hashCidWords, readCidU32 } from './cid-set.ts';

const INITIAL_CAPACITY = 32;
const thresholdFor = (capacity: number): number => ((capacity * 7) / 10) | 0;

// offsets are stored as 32-bit integers
const MAX_CAR_BYTES = 0xffff_ffff;

// unwraps subclasses like Node.js Buffer, as theirs would otherwise carry over to every subarray
const toPlainUint8Array = (buf: Uint8Array): Uint8Array => {
	return buf.constructor === Uint8Array ? buf : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
};

/**
 * flat open-addressed offset index over an in-memory CAR archive, up to 4 GiB in size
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
	 * @param buf plain `Uint8Array` holding the CAR archive, no larger than 4 GiB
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
	 * parses and indexes a CAR v1 archive without allocating per-block `CarEntry` or `Cid` objects during the
	 * scan
	 *
	 * @param buf CAR archive bytes
	 * @param options verification options
	 * @returns CAR roots, populated index, and total block count (including duplicates)
	 * @throws {RangeError} if the buffer is larger than 4 GiB or has malformed CAR/CID framing
	 * @throws {BlockMismatchError} if `verifyBlocks` is true and a block fails hash verification
	 */
	static fromCar(
		buf: Uint8Array,
		options?: { verifyBlocks?: boolean },
	): { roots: CidLink[]; index: CarBlockIndex; blockCount: number } {
		const plain = toPlainUint8Array(buf);
		if (plain.byteLength > MAX_CAR_BYTES) {
			throw new RangeError(`car archive is too large to read from memory; bytes=${plain.byteLength}`);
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

	/** number of slots, including the ones that are unoccupied */
	get capacity(): number {
		return this.#mask + 1;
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
			this.#rehash((this.#mask + 1) << 1, null);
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
		return this.findSlot(cid) >= 0;
	}

	/**
	 * returns a subarray view of the block payload for a raw 36-byte CID, or null if absent
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns block bytes subarray, or null if absent
	 */
	getBytes(cid: Uint8Array): Uint8Array | null {
		const slot = this.findSlot(cid);
		return slot >= 0 ? this.bytesAt(slot) : null;
	}

	/**
	 * returns a subarray view of the block payload in a slot
	 *
	 * @param slot occupied slot, as returned by {@link CarBlockIndex.findSlot}
	 * @returns block bytes subarray
	 */
	bytesAt(slot: number): Uint8Array {
		const off = slot * 3;
		const cidStart = this.#table[off]!;
		const bytesEnd = this.#table[off + 1]!;
		return this.#buf.subarray(cidStart + 36, bytesEnd);
	}

	/**
	 * reconstructs the full {@link CarEntry} for the block in a slot
	 *
	 * @param slot occupied slot, as returned by {@link CarBlockIndex.findSlot}
	 * @returns reconstructed CAR entry
	 */
	entryAt(slot: number): CarEntry {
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

	/**
	 * drops all blocks that aren't in a set
	 *
	 * @param blocks set of blocks in this index to keep
	 */
	retain(blocks: CarBlockSet): void {
		this.#rehash(this.#mask + 1, blocks);
	}

	/**
	 * finds the slot holding a raw 36-byte CID, which stays the same until the index is modified
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns slot number, or -1 if absent
	 */
	findSlot(cid: Uint8Array): number {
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

	#rehash(newCap: number, retain: CarBlockSet | null): void {
		const oldCap = this.#mask + 1;
		const oldTable = this.#table;
		const newMask = newCap - 1;
		const newTable = new Uint32Array(newCap * 3);
		let size = 0;

		for (let i = 0; i < oldCap; i++) {
			const oldOff = i * 3;
			const cidStart = oldTable[oldOff]!;
			if (cidStart === 0 || (retain !== null && !retain.has(i))) {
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
			size++;
		}

		this.#mask = newMask;
		this.#threshold = thresholdFor(newCap);
		this.#table = newTable;
		this.#size = size;
	}
}

/**
 * set of blocks in a {@link CarBlockIndex}, only taking up one bit for every slot in it
 *
 * @internal
 */
export class CarBlockSet {
	readonly #bits: Uint32Array;
	#size = 0;

	/**
	 * creates an empty set, which is valid until the index is modified
	 *
	 * @param index CAR block index
	 */
	constructor(index: CarBlockIndex) {
		this.#bits = new Uint32Array(Math.ceil(index.capacity / 32));
	}

	/** number of blocks in the set */
	get size(): number {
		return this.#size;
	}

	/**
	 * checks whether a block is in the set
	 *
	 * @param slot slot of the block
	 * @returns true if present
	 */
	has(slot: number): boolean {
		return (this.#bits[slot >>> 5]! & (1 << (slot & 31))) !== 0;
	}

	/**
	 * adds a block to the set
	 *
	 * @param slot slot of the block
	 * @returns true if newly added, false if already present
	 */
	add(slot: number): boolean {
		if (this.has(slot)) {
			return false;
		}

		this.#bits[slot >>> 5]! |= 1 << (slot & 31);
		this.#size++;
		return true;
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
