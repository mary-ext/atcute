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

import { getKeyHeight } from './key.ts';
import { type MSTNode, deserializeMstNode } from './node.ts';
import type { RecordDelta } from './types.ts';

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

/**
 * computes sorted record-level deltas from the sets of created and deleted MST nodes
 *
 * @param created nodes present in target but not base
 * @param deleted nodes present in base but not target
 * @returns sorted list of record deltas
 * @internal
 */
export const computeRecordDeltas = (created: CidMap<MSTNode>, deleted: CidMap<MSTNode>): RecordDelta[] => {
	const createdKv = new Map<string, CidLink>();
	for (const [, node] of created.rawEntries()) {
		const keys = node.keys;
		const values = node.values;
		for (let i = 0, len = keys.length; i < len; i++) {
			createdKv.set(keys[i]!, values[i]!);
		}
	}

	const deletedKv = new Map<string, CidLink>();
	for (const [, node] of deleted.rawEntries()) {
		const keys = node.keys;
		const values = node.values;
		for (let i = 0, len = keys.length; i < len; i++) {
			deletedKv.set(keys[i]!, values[i]!);
		}
	}

	const ops: RecordDelta[] = [];

	for (const [key, value] of createdKv) {
		const prev = deletedKv.get(key);
		if (prev === undefined) {
			ops.push({ type: 'create', key, value });
		} else if (!isSameCidLink(prev, value)) {
			ops.push({ type: 'update', key, prev, value });
		}
	}

	for (const [key, prev] of deletedKv) {
		if (!createdKv.has(key)) {
			ops.push({ type: 'delete', key, prev });
		}
	}

	ops.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return ops;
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
