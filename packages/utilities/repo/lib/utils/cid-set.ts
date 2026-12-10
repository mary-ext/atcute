const INITIAL_CAPACITY = 32;
const thresholdFor = (capacity: number): number => ((capacity * 7) / 10) | 0;

/**
 * flat open-addressed set keyed by raw 36-byte CID buffers
 *
 * @internal
 */
export class CidSet {
	#mask = 0;
	#threshold = 0;
	#size = 0;
	#seed = (Math.random() * 0x100000000) >>> 0;

	// 9 uint32 words per 36-byte CID, stored flat to avoid per-entry heap objects
	#data: Uint32Array | null = null;
	// 1 bit per slot
	#occ: Uint32Array | null = null;

	/** number of CIDs stored in the set */
	get size(): number {
		return this.#size;
	}

	/**
	 * checks whether a raw 36-byte CID is in the set
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if present
	 */
	has(cid: Uint8Array): boolean {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		if (this.#size === 0) {
			return false;
		}

		const w0 = readCidU32(cid, 0);
		const w1 = readCidU32(cid, 4);
		const w2 = readCidU32(cid, 8);
		const w3 = readCidU32(cid, 12);
		const w4 = readCidU32(cid, 16);
		const w5 = readCidU32(cid, 20);
		const w6 = readCidU32(cid, 24);
		const w7 = readCidU32(cid, 28);
		const w8 = readCidU32(cid, 32);

		return this.#probeWords(w0, w1, w2, w3, w4, w5, w6, w7, w8) >= 0;
	}

	/**
	 * inserts a raw 36-byte CID if absent
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if newly inserted, false if already present
	 */
	add(cid: Uint8Array): boolean {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		if (this.#data === null) {
			this.#alloc(INITIAL_CAPACITY);
		}

		const w0 = readCidU32(cid, 0);
		const w1 = readCidU32(cid, 4);
		const w2 = readCidU32(cid, 8);
		const w3 = readCidU32(cid, 12);
		const w4 = readCidU32(cid, 16);
		const w5 = readCidU32(cid, 20);
		const w6 = readCidU32(cid, 24);
		const w7 = readCidU32(cid, 28);
		const w8 = readCidU32(cid, 32);

		// load factor is capped below 1, so probing before growing avoids rehashing on duplicate adds
		let slot = this.#probeWords(w0, w1, w2, w3, w4, w5, w6, w7, w8);
		if (slot >= 0) {
			return false;
		}

		if (this.#size >= this.#threshold) {
			this.#grow();
			slot = this.#probeWords(w0, w1, w2, w3, w4, w5, w6, w7, w8);
		}

		const target = ~slot;
		const occ = this.#occ!;
		occ[target >>> 5] = occ[target >>> 5]! | (1 << (target & 31));

		const data = this.#data!;
		const off = (target << 3) + target;
		data[off] = w0;
		data[off + 1] = w1;
		data[off + 2] = w2;
		data[off + 3] = w3;
		data[off + 4] = w4;
		data[off + 5] = w5;
		data[off + 6] = w6;
		data[off + 7] = w7;
		data[off + 8] = w8;
		this.#size++;
		return true;
	}

	/** removes all entries from the set */
	clear(): void {
		this.#mask = 0;
		this.#threshold = 0;
		this.#size = 0;
		this.#data = null;
		this.#occ = null;
	}

	#alloc(cap: number): void {
		this.#mask = cap - 1;
		this.#threshold = thresholdFor(cap);
		this.#data = new Uint32Array(cap * 9);
		this.#occ = new Uint32Array(cap >>> 5);
	}

	// returns non-negative slot index when found, or `~emptySlot` when absent
	#probeWords(
		w0: number,
		w1: number,
		w2: number,
		w3: number,
		w4: number,
		w5: number,
		w6: number,
		w7: number,
		w8: number,
	): number {
		const mask = this.#mask;
		const occ = this.#occ!;
		const data = this.#data!;
		let slot = hashCidWords(w0, w1, w2, w3, w4, w5, w6, w7, w8, this.#seed) & mask;

		while (true) {
			if ((occ[slot >>> 5]! & (1 << (slot & 31))) === 0) {
				return ~slot;
			}

			const off = (slot << 3) + slot;
			// check digest words before the 4-byte CID header (`w0`), which is identical across all DAG-CBOR CIDs
			if (
				data[off + 1] === w1 &&
				data[off + 2] === w2 &&
				data[off + 3] === w3 &&
				data[off + 4] === w4 &&
				data[off + 5] === w5 &&
				data[off + 6] === w6 &&
				data[off + 7] === w7 &&
				data[off + 8] === w8 &&
				data[off] === w0
			) {
				return slot;
			}

			slot = (slot + 1) & mask;
		}
	}

	#grow(): void {
		const oldCap = this.#mask + 1;
		const oldOcc = this.#occ!;
		const oldData = this.#data!;
		const seed = this.#seed;

		const newCap = oldCap << 1;
		const newMask = newCap - 1;
		const newData = new Uint32Array(newCap * 9);
		const newOcc = new Uint32Array(newCap >>> 5);

		for (let i = 0; i < oldCap; i++) {
			if ((oldOcc[i >>> 5]! & (1 << (i & 31))) === 0) {
				continue;
			}

			const oldOff = (i << 3) + i;
			const w0 = oldData[oldOff]!;
			const w1 = oldData[oldOff + 1]!;
			const w2 = oldData[oldOff + 2]!;
			const w3 = oldData[oldOff + 3]!;
			const w4 = oldData[oldOff + 4]!;
			const w5 = oldData[oldOff + 5]!;
			const w6 = oldData[oldOff + 6]!;
			const w7 = oldData[oldOff + 7]!;
			const w8 = oldData[oldOff + 8]!;

			let slot = hashCidWords(w0, w1, w2, w3, w4, w5, w6, w7, w8, seed) & newMask;
			while ((newOcc[slot >>> 5]! & (1 << (slot & 31))) !== 0) {
				slot = (slot + 1) & newMask;
			}

			newOcc[slot >>> 5] = newOcc[slot >>> 5]! | (1 << (slot & 31));
			const newOff = (slot << 3) + slot;
			newData[newOff] = w0;
			newData[newOff + 1] = w1;
			newData[newOff + 2] = w2;
			newData[newOff + 3] = w3;
			newData[newOff + 4] = w4;
			newData[newOff + 5] = w5;
			newData[newOff + 6] = w6;
			newData[newOff + 7] = w7;
			newData[newOff + 8] = w8;
		}

		this.#mask = newMask;
		this.#threshold = thresholdFor(newCap);
		this.#data = newData;
		this.#occ = newOcc;
	}
}

/** @internal */
export const readCidU32 = (buf: Uint8Array, off: number): number => {
	return (buf[off]! | (buf[off + 1]! << 8) | (buf[off + 2]! << 16) | (buf[off + 3]! << 24)) >>> 0;
};

/** @internal */
export const hashCidWords = (
	w0: number,
	w1: number,
	w2: number,
	w3: number,
	w4: number,
	w5: number,
	w6: number,
	w7: number,
	w8: number,
	seed: number,
): number => {
	let h = seed;
	h = Math.imul(h ^ w0, 0x9e3779b1);
	h = Math.imul(h ^ w1, 0x85ebca6b);
	h = Math.imul(h ^ w2, 0xc2b2ae35);
	h = Math.imul(h ^ w3, 0x27d4eb2f);
	h = Math.imul(h ^ w4, 0x165667b1);
	h = Math.imul(h ^ w5, 0x9e3779b1);
	h = Math.imul(h ^ w6, 0x85ebca6b);
	h = Math.imul(h ^ w7, 0xc2b2ae35);
	h = Math.imul(h ^ w8, 0x27d4eb2f);
	return (h ^ (h >>> 16)) >>> 0;
};
