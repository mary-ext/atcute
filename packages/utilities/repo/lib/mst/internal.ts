import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { equals } from '@atcute/uint8array';

import { InvalidMstNodeError } from '../errors.ts';
import {
	type AsyncBlockSource,
	type SyncBlockSource,
	assertDagCborCid,
	verifyBlockBytes,
} from '../storage.ts';
import type { CidMap } from '../utils/cid-map.ts';
import { CidLruCache } from '../utils/lru.ts';

import { assertMstKey, getKeyHeight } from './key.ts';
import { type MSTNode, deserializeMstNode } from './node.ts';
import type { MstWriteOp, RecordDelta } from './types.ts';
import type { RangeBound } from './walker.ts';

/** @internal */
export const DEFAULT_CACHE_SIZE = 1024;

/** @internal */
export const EMPTY_STRINGS: readonly string[] = [];

/** @internal */
export const EMPTY_CIDS: readonly CidLink[] = [];

/** @internal */
export const EMPTY_SUBTREES: readonly (CidLink | null)[] = [null];

/** @internal */
export const EMPTY_SYNC_SOURCE: SyncBlockSource = {
	get() {
		return null;
	},
};

/** @internal */
export const EMPTY_ASYNC_SOURCE: AsyncBlockSource = {
	async get() {
		return null;
	},
};

/**
 * compares two CID links by their raw bytes
 *
 * @param a first CID link
 * @param b second CID link
 * @returns true if both CID links have identical bytes
 * @internal
 */
export const isSameCidLink = (a: CidLink, b: CidLink): boolean => {
	return a === b || equals(CID.toLinkBytes(a), CID.toLinkBytes(b));
};

/**
 * compares two nullable CID links by their raw bytes
 *
 * @param a first CID link or null
 * @param b second CID link or null
 * @returns true if both are null or have identical bytes
 * @internal
 */
export const isSameNullableCidLink = (a: CidLink | null, b: CidLink | null): boolean => {
	if (a === b) {
		return true;
	}
	if (a === null || b === null) {
		return false;
	}
	return equals(CID.toLinkBytes(a), CID.toLinkBytes(b));
};

/**
 * validates a block's CID and optional hash, decodes it into an {@link MSTNode}, and caches its CID/bytes
 *
 * @param cid expected CID link
 * @param bytes raw block bytes
 * @param options verification and height-validation flags
 * @returns decoded {@link MSTNode}
 * @internal
 */
export const decodeNodeBlock = (
	cid: CidLink,
	bytes: Uint8Array,
	options: { verifyBlocks: boolean; validateHeights: boolean },
): MSTNode => {
	assertDagCborCid(cid);

	if (options.verifyBlocks) {
		verifyBlockBytes(cid, bytes);
	}

	const node = deserializeMstNode(bytes, options.validateHeights, cid);
	node._cid = cid;
	node._bytes = bytes;
	return node;
};

/**
 * validates that all keys in a node share the same MST height
 *
 * @param node MST node to check
 * @throws {InvalidMstNodeError} if key heights are inconsistent
 * @internal
 */
export const validateNodeHeights = (node: MSTNode): void => {
	const keys = node.keys;
	const len = keys.length;
	if (len <= 1) {
		return;
	}

	const expected = node.height;
	for (let i = 1; i < len; i++) {
		if (getKeyHeight(keys[i]!) !== expected) {
			throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
		}
	}
};

/** @internal */
export interface RangeFrame {
	node: MSTNode;
	lpath: string;
	rpath: string;
	depth: number;
	idx: number;
	descended: boolean;
	parent: RangeFrame | null;
}

/** @internal */
export interface NodeFrame {
	node: MSTNode;
	lpath: string;
	rpath: string;
	depth: number;
	idx: number;
	parent: NodeFrame | null;
}

/**
 * LRU cache of decoded MST nodes paired with a scaled Bloom doorkeeper for low-level nodes (`height <= 1`).
 *
 * once full, one-shot leaf and height-1 misses are recorded in the doorkeeper rather than evicting hot
 * upper-level interior nodes; repeated accesses pass the doorkeeper and enter the LRU.
 *
 * @internal
 */
export class MstNodeCache {
	readonly #lru: CidLruCache<MSTNode>;
	readonly #bitMask: number;
	readonly #wordCount: number;
	readonly #resetAt: number;
	#bits: Uint32Array | null = null;
	#inserts = 0;

	constructor(capacity: number) {
		this.#lru = new CidLruCache(capacity);

		// allocate ~8 bits per cache slot (capped at 1M bits = 128 KiB) and reset at 25% fill so the filter
		// never saturates regardless of `capacity`
		let bitCount = 1024;
		const targetBits = Math.min(1 << 20, Math.max(1024, capacity * 8));
		while (bitCount < targetBits) {
			bitCount <<= 1;
		}

		this.#bitMask = bitCount - 1;
		this.#wordCount = bitCount >>> 5;
		this.#resetAt = bitCount >>> 2;
	}

	/**
	 * retrieves a cached MST node by raw 36-byte CID
	 *
	 * @param rawCid raw 36-byte CID bytes
	 * @returns cached node, or undefined on miss
	 */
	get(rawCid: Uint8Array): MSTNode | undefined {
		return this.#lru.get(rawCid);
	}

	/**
	 * admits an MST node into the cache, gating low-level nodes behind the doorkeeper once full
	 *
	 * @param rawCid raw 36-byte CID bytes
	 * @param node decoded MST node
	 */
	put(rawCid: Uint8Array, node: MSTNode): void {
		const lru = this.#lru;
		if (lru.capacity <= 0) {
			return;
		}

		if (lru.size >= lru.capacity) {
			const height = node._height;
			const isLow = height !== undefined ? height !== null && height <= 1 : !hasChildSubtree(node);
			if (isLow && !this.#admit(rawCid)) {
				return;
			}
		}

		lru.put(rawCid, node);
	}

	#admit(rawCid: Uint8Array): boolean {
		let bits = this.#bits;
		if (bits === null) {
			bits = new Uint32Array(this.#wordCount);
			this.#bits = bits;
		}

		// bytes 4..9 are SHA-256 digest bytes, giving two independent probes up to 24 bits wide
		const mask = this.#bitMask;
		const h1 = (rawCid[4]! | (rawCid[5]! << 8) | (rawCid[6]! << 16)) & mask;
		const h2 = (rawCid[7]! | (rawCid[8]! << 8) | (rawCid[9]! << 16)) & mask;
		const w1 = h1 >>> 5;
		const b1 = 1 << (h1 & 31);
		const w2 = h2 >>> 5;
		const b2 = 1 << (h2 & 31);

		if ((bits[w1]! & b1) !== 0 && (bits[w2]! & b2) !== 0) {
			return true;
		}

		if (++this.#inserts > this.#resetAt) {
			bits.fill(0);
			this.#inserts = 1;
		}

		bits[w1] = bits[w1]! | b1;
		bits[w2] = bits[w2]! | b2;
		return false;
	}
}

/**
 * computes the starting key index for a forward range scan within `node`
 *
 * @param node MST node to enter
 * @param lpath exclusive lower key bound of `node`
 * @param lower normalized range lower bound
 * @returns starting index in `[0, node.keys.length]`
 * @internal
 */
export const initialForwardIdx = (node: MSTNode, lpath: string, lower: RangeBound | null): number => {
	if (lower === null || lpath >= lower.value) {
		return 0;
	}
	return node.lowerBound(lower.value);
};

/**
 * computes the starting key index for a reverse range scan within `node`
 *
 * @param node MST node to enter
 * @param rpath exclusive upper key bound of `node`
 * @param upper normalized range upper bound
 * @returns starting index in `[-1, node.keys.length - 1]`
 * @internal
 */
export const initialReverseIdx = (node: MSTNode, rpath: string, upper: RangeBound | null): number => {
	const len = node.keys.length;
	if (upper === null || rpath <= upper.value) {
		return len - 1;
	}
	const bound = node.lowerBound(upper.value);
	return bound < len ? bound : len - 1;
};

/**
 * checks whether `node` has at least one non-null child subtree
 *
 * @param node MST node to inspect
 * @returns true if any child subtree is non-null
 * @internal
 */
export const hasChildSubtree = (node: MSTNode): boolean => {
	const subtrees = node.subtrees;
	for (let i = 0, len = subtrees.length; i < len; i++) {
		if (subtrees[i] !== null) {
			return true;
		}
	}
	return false;
};

/**
 * computes sorted record-level deltas from the sets of created and deleted MST nodes
 *
 * @param created nodes present in target but not base
 * @param deleted nodes present in base but not target
 * @returns sorted list of record deltas
 * @internal
 */
export const computeRecordDeltas = (created: CidMap<MSTNode>, deleted: CidMap<MSTNode>): RecordDelta[] => {
	const deletedKv = new Map<string, CidLink>();
	for (const [, node] of deleted.rawEntries()) {
		const keys = node.keys;
		const values = node.values;
		for (let i = 0, len = keys.length; i < len; i++) {
			deletedKv.set(keys[i]!, values[i]!);
		}
	}

	const ops: RecordDelta[] = [];

	for (const [, node] of created.rawEntries()) {
		const keys = node.keys;
		const values = node.values;
		for (let i = 0, len = keys.length; i < len; i++) {
			const key = keys[i]!;
			const value = values[i]!;
			const prev = deletedKv.get(key);
			if (prev === undefined) {
				ops.push({ type: 'create', key, value });
			} else {
				deletedKv.delete(key);
				if (!isSameCidLink(prev, value)) {
					ops.push({ type: 'update', key, prev, value });
				}
			}
		}
	}

	for (const [key, prev] of deletedKv) {
		ops.push({ type: 'delete', key, prev });
	}

	ops.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return ops;
};

/** @internal */
export type PreparedMstOp =
	| { type: 'set'; key: string; value: CidLink; height: number }
	| { type: 'delete'; key: string; height: number };

/**
 * validates, deduplicates (last write wins), computes heights, and sorts a batch of MST write ops
 *
 * @param ops input write operations
 * @returns deduplicated ascending ops and highest `set` key height (-1 if no `set` ops)
 * @internal
 */
export const prepareBatchOps = (
	ops: readonly MstWriteOp[],
): { sorted: PreparedMstOp[]; maxSetHeight: number } => {
	const dedup = new Map<string, MstWriteOp>();
	for (let i = 0, len = ops.length; i < len; i++) {
		const op = ops[i]!;
		assertMstKey(op.key);
		dedup.set(op.key, op);
	}

	const sorted: PreparedMstOp[] = [];
	let maxSetHeight = -1;

	for (const op of dedup.values()) {
		const height = getKeyHeight(op.key);
		if (op.type === 'set') {
			if (height > maxSetHeight) {
				maxSetHeight = height;
			}
			sorted.push({ type: 'set', key: op.key, value: op.value, height });
		} else {
			sorted.push({ type: 'delete', key: op.key, height });
		}
	}

	sorted.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return { sorted, maxSetHeight };
};

/**
 * checks if a slice of sorted ops contains any op that can affect a subtree at `maxHeight`
 *
 * @param sorted sorted prepared ops
 * @param lo start index (inclusive)
 * @param hi end index (exclusive)
 * @param maxHeight maximum op height to match
 * @param emptySubtree whether the target subtree is empty (deletes are no-ops)
 * @returns true if at least one op applies at or below `maxHeight`
 * @internal
 */
export const hasOpAtOrBelow = (
	sorted: readonly PreparedMstOp[],
	lo: number,
	hi: number,
	maxHeight: number,
	emptySubtree: boolean,
): boolean => {
	for (let i = lo; i < hi; i++) {
		const op = sorted[i]!;
		if (op.height <= maxHeight && (!emptySubtree || op.type === 'set')) {
			return true;
		}
	}
	return false;
};

/**
 * advances `cursor` to the next op at `height` that is either a `set` or a `delete` at or past `minKey`
 *
 * @param sorted sorted prepared ops
 * @param cursor current search index
 * @param hi end index (exclusive)
 * @param height target MST node height
 * @param minKey current existing node key, or null when no existing keys remain
 * @returns index of the next active op at `height`, or `hi` if none
 * @internal
 */
export const advanceToOpAtHeight = (
	sorted: readonly PreparedMstOp[],
	cursor: number,
	hi: number,
	height: number,
	minKey: string | null,
): number => {
	let idx = cursor;
	while (idx < hi) {
		const candidate = sorted[idx]!;
		if (
			candidate.height === height &&
			(candidate.type === 'set' || (minKey !== null && candidate.key >= minKey))
		) {
			break;
		}
		idx++;
	}
	return idx;
};

/** @internal */
export const replaceAt = <T>(arr: readonly T[], index: number, value: T): readonly T[] => {
	return arr.with(index, value);
};

/** @internal */
export const insertAt = <T>(arr: readonly T[], index: number, value: T): readonly T[] => {
	return arr.toSpliced(index, 0, value);
};

/** @internal */
export const removeAt = <T>(arr: readonly T[], index: number): readonly T[] => {
	return arr.toSpliced(index, 1);
};
