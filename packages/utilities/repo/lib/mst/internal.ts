import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { equals } from '@atcute/uint8array';

import {
	type AsyncBlockSource,
	type SyncBlockSource,
	assertDagCborCid,
	verifyBlockBytes,
} from '../storage.ts';
import type { CidMap } from '../utils/cid-map.ts';

import { MSTNode } from './node.ts';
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
 * compares two CID links by their raw 36-byte buffers without base32 encoding
 *
 * @param a first CID link
 * @param b second CID link
 * @returns true if both CID links represent the exact same CID bytes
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
 * @param verifyBlocks whether to verify SHA-256 hash against `cid`
 * @returns decoded {@link MSTNode}
 * @internal
 */
export const decodeNodeBlock = (cid: CidLink, bytes: Uint8Array, verifyBlocks: boolean): MSTNode => {
	assertDagCborCid(cid);

	if (verifyBlocks) {
		verifyBlockBytes(cid, bytes);
	}

	const node = MSTNode.deserialize(bytes);
	node._cid = cid;
	node._bytes = bytes;
	return node;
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
