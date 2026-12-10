import * as CID from '@atcute/cid';

interface Slot<V> {
	/** raw 36-byte CID */
	c: Uint8Array;
	v: V;
}

/**
 * map keyed by raw 36-byte CID buffers
 *
 * @internal
 */
export class CidMap<V> {
	// use string-keyed maps for collisions to avoid linear scans on crafted digests
	#map = new Map<number, Slot<V> | Map<string, Slot<V>>>();
	#size = 0;

	/** number of entries stored in the map */
	get size(): number {
		return this.#size;
	}

	/**
	 * retrieves the value associated with a raw 36-byte CID
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns stored value, or undefined if absent
	 */
	get(cid: Uint8Array): V | undefined {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		if (this.#size === 0) {
			return undefined;
		}

		const slot = this.#map.get(keyOf(cid));
		if (slot === undefined) {
			return undefined;
		}

		if (slot instanceof Map) {
			return slot.get(cidString(cid))?.v;
		}

		return isSameCid(slot.c, cid) ? slot.v : undefined;
	}

	/**
	 * checks whether a raw 36-byte CID exists in the map
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if present, false otherwise
	 */
	has(cid: Uint8Array): boolean {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		if (this.#size === 0) {
			return false;
		}

		const slot = this.#map.get(keyOf(cid));
		if (slot === undefined) {
			return false;
		}

		if (slot instanceof Map) {
			return slot.has(cidString(cid));
		}

		return isSameCid(slot.c, cid);
	}

	/**
	 * stores a value under a raw 36-byte CID
	 *
	 * @param cid raw 36-byte CID bytes
	 * @param value value to store
	 */
	set(cid: Uint8Array, value: V): void {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		const key = keyOf(cid);
		const slot = this.#map.get(key);

		if (slot instanceof Map) {
			const str = cidString(cid);
			if (!slot.has(str)) {
				this.#size++;
			}
			slot.set(str, { c: cid, v: value });
		} else if (slot === undefined) {
			this.#map.set(key, { c: cid, v: value });
			this.#size++;
		} else if (isSameCid(slot.c, cid)) {
			slot.v = value;
		} else {
			const collided = new Map<string, Slot<V>>();
			collided.set(cidString(slot.c), slot);
			collided.set(cidString(cid), { c: cid, v: value });

			this.#map.set(key, collided);
			this.#size++;
		}
	}

	/**
	 * removes an entry by raw 36-byte CID
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if an entry was removed, false otherwise
	 */
	delete(cid: Uint8Array): boolean {
		if (cid.length !== 36) {
			throw new RangeError(`invalid cid length; expected=36; got=${cid.length}`);
		}

		if (this.#size === 0) {
			return false;
		}

		const key = keyOf(cid);

		const slot = this.#map.get(key);

		if (slot instanceof Map) {
			const deleted = slot.delete(cidString(cid));
			if (deleted) {
				this.#size--;
				if (slot.size === 0) {
					this.#map.delete(key);
				}
			}
			return deleted;
		}

		if (slot !== undefined && isSameCid(slot.c, cid)) {
			this.#map.delete(key);
			this.#size--;
			return true;
		}

		return false;
	}

	/** removes all entries from the map */
	clear(): void {
		this.#map.clear();
		this.#size = 0;
	}

	/** iterates over entries as raw 36-byte CID buffers and values */
	*rawEntries(): Generator<[cid: Uint8Array, value: V]> {
		for (const slot of this.#map.values()) {
			if (slot instanceof Map) {
				for (const item of slot.values()) {
					yield [item.c, item.v];
				}
			} else {
				yield [slot.c, slot.v];
			}
		}
	}

	/** iterates over entries as CID strings and values */
	*entries(): Generator<[cid: string, value: V]> {
		for (const slot of this.#map.values()) {
			if (slot instanceof Map) {
				for (const [str, item] of slot) {
					yield [str, item.v];
				}
			} else {
				yield [cidString(slot.c), slot.v];
			}
		}
	}
}

const keyOf = (cid: Uint8Array): number => {
	// 30 bits from the start of the digest, keeping the key a small integer
	return cid[4]! | (cid[5]! << 8) | (cid[6]! << 16) | ((cid[7]! & 0x3f) << 24);
};

const isSameCid = (a: Uint8Array, b: Uint8Array): boolean => {
	if (a === b) {
		return true;
	}

	// check digest bytes (4..35) before the 4-byte CID header (0..3), which is identical across DAG-CBOR CIDs
	for (let i = 4; i < 36; i++) {
		if (a[i] !== b[i]) {
			return false;
		}
	}

	return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
};

const cidString = (cid: Uint8Array): string => {
	return CID.toString(CID.decode(cid));
};
