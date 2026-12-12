import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { equals } from '@atcute/uint8array';

import { InvalidMstNodeError } from '../errors.ts';
import {
	type AsyncBlockSource,
	BlockMap,
	type SyncBlockSource,
	assertDagCborCid,
	verifyBlockBytes,
} from '../storage.ts';

import { assertMstKey, getKeyHeight } from './key.ts';
import { EMPTY_NODE_CID, MSTNode, deserializeMstNode } from './node.ts';
import type { MstWriteOp } from './types.ts';

/** @internal */
export const DEFAULT_CACHE_SIZE = 1024;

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

let emptyBlockMap: BlockMap | undefined;

/**
 * returns a shared {@link BlockMap} containing only the canonical empty MST node
 *
 * @returns shared empty-node block map
 * @internal
 */
export const getEmptyBlockMap = (): BlockMap => {
	return (emptyBlockMap ??= new BlockMap([[EMPTY_NODE_CID, MSTNode.empty().bytes]]));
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
export const validateUniformKeyHeights = (node: MSTNode): void => {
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
export type PreparedMstOp =
	| { action: 'set'; key: string; value: CidLink; height: number }
	| { action: 'delete'; key: string; height: number };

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
	if (ops.length === 1) {
		const op = ops[0]!;
		assertMstKey(op.key);
		const height = getKeyHeight(op.key);
		if (op.action === 'set') {
			return {
				sorted: [{ action: 'set', key: op.key, value: op.value, height }],
				maxSetHeight: height,
			};
		}
		return {
			sorted: [{ action: 'delete', key: op.key, height }],
			maxSetHeight: -1,
		};
	}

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
		if (op.action === 'set') {
			if (height > maxSetHeight) {
				maxSetHeight = height;
			}
			sorted.push({ action: 'set', key: op.key, value: op.value, height });
		} else {
			sorted.push({ action: 'delete', key: op.key, height });
		}
	}

	sorted.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return { sorted, maxSetHeight };
};
