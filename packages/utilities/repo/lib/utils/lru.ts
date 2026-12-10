import { CidMap } from './cid-map.ts';

interface LRUNode<V> {
	key: Uint8Array;
	value: V;
	prev: LRUNode<V> | null;
	next: LRUNode<V> | null;
}

/**
 * a fixed-capacity LRU cache keyed by raw 36-byte CID buffers, avoiding base32 encoding on cache hits/misses
 *
 * @internal
 */
export class CidLruCache<V> {
	readonly #capacity: number;
	#count = 0;

	#map = new CidMap<LRUNode<V>>();
	#head: LRUNode<V> | null = null;
	#tail: LRUNode<V> | null = null;

	/**
	 * creates a new CID-keyed LRU cache with the specified capacity
	 *
	 * @param capacity maximum number of entries to retain
	 */
	constructor(capacity: number) {
		this.#capacity = capacity;
	}

	/** maximum capacity of the cache */
	get capacity(): number {
		return this.#capacity;
	}

	/** current number of entries stored in the cache */
	get size(): number {
		return this.#count;
	}

	/**
	 * gets a value without affecting its recency position
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns stored value, or undefined if absent
	 */
	peek(cid: Uint8Array): V | undefined {
		return this.#map.get(cid)?.value;
	}

	/**
	 * gets a value and marks it as most recently used
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns stored value, or undefined if absent
	 */
	get(cid: Uint8Array): V | undefined {
		const node = this.#map.get(cid);
		if (node === undefined) {
			return undefined;
		}

		this.#moveToFront(node);
		return node.value;
	}

	/**
	 * stores a value under a raw 36-byte CID, marking it as most recently used and evicting the least recently
	 * used entry if at capacity
	 *
	 * @param cid raw 36-byte CID bytes
	 * @param value value to associate with the CID
	 */
	put(cid: Uint8Array, value: V): void {
		if (this.#capacity <= 0) {
			return;
		}

		const existing = this.#map.get(cid);
		if (existing !== undefined) {
			existing.value = value;
			this.#moveToFront(existing);
			return;
		}

		const node: LRUNode<V> = { key: cid, value, prev: null, next: null };
		this.#map.set(cid, node);
		this.#addToFront(node);
		this.#count++;

		this.#evict();
	}

	/**
	 * removes an entry by raw 36-byte CID
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if removed, false if absent
	 */
	delete(cid: Uint8Array): boolean {
		const node = this.#map.get(cid);
		if (node === undefined) {
			return false;
		}

		this.#map.delete(cid);
		this.#removeNode(node);
		this.#count--;
		return true;
	}

	/** removes all entries from the cache */
	clear(): void {
		this.#map.clear();
		this.#head = null;
		this.#tail = null;
		this.#count = 0;
	}

	/**
	 * checks whether a CID exists in the cache
	 *
	 * @param cid raw 36-byte CID bytes
	 * @returns true if present, false otherwise
	 */
	has(cid: Uint8Array): boolean {
		return this.#map.has(cid);
	}

	#moveToFront(node: LRUNode<V>): void {
		if (this.#head === node) {
			return;
		}

		if (node.prev !== null) {
			node.prev.next = node.next;
		}

		if (node.next !== null) {
			node.next.prev = node.prev;
		} else {
			this.#tail = node.prev;
		}

		node.prev = null;
		node.next = this.#head;

		this.#head!.prev = node;
		this.#head = node;
	}

	#addToFront(node: LRUNode<V>): void {
		node.next = this.#head;
		node.prev = null;

		if (this.#head !== null) {
			this.#head.prev = node;
		} else {
			this.#tail = node;
		}

		this.#head = node;
	}

	#removeNode(node: LRUNode<V>): void {
		if (node.prev !== null) {
			node.prev.next = node.next;
		} else {
			this.#head = node.next;
		}

		if (node.next !== null) {
			node.next.prev = node.prev;
		} else {
			this.#tail = node.prev;
		}
	}

	#evict(): void {
		const excess = this.#count - this.#capacity;
		if (excess <= 0) {
			return;
		}

		let current: LRUNode<V> = this.#tail!;

		for (let i = 0; i < excess; i++) {
			this.#map.delete(current.key);
			current = current.prev!;
		}

		current.next = null;
		this.#tail = current;

		this.#count -= excess;
	}
}
