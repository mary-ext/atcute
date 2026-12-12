import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { InvalidMstNodeError } from '../errors.ts';
import { type AsyncBlockSource, BlockMap, type SyncBlockSource, assertDagCborCid } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';
import { CidSet } from '../utils/cid-set.ts';

import {
	EMPTY_CIDS,
	EMPTY_STRINGS,
	EMPTY_SUBTREES,
	type PreparedMstOp,
	advanceToOpAtHeight,
	hasOpAtOrBelow,
	isSameCidLink,
	isSameNullableCidLink,
} from './internal.ts';
import { MAX_MST_DEPTH } from './key.ts';
import { MSTNode } from './node.ts';

/**
 * internal control-flow signal thrown when a synchronous mutation hits an uncached block under
 * {@link AsyncMst}
 *
 * @internal
 */
export class NotLoaded {
	readonly cid: CidLink;

	constructor(cid: CidLink) {
		this.cid = cid;
	}
}

/** @internal */
export interface MutationLoader {
	load(cid: CidLink): MSTNode;
}

/** @internal */
export interface MutationOutcome {
	root: CidLink;
	changed: boolean;
	newBlocks: BlockMap;
	removedNodes: CidLink[];
	newNodes: CidMap<MSTNode>;
}

/**
 * applies prepared MST write operations synchronously against `loader` without mutating any external state,
 * returning the new root CID, reachable newly created blocks, and retired pre-existing node CIDs
 *
 * @param loader synchronous node loader (may throw {@link NotLoaded} under async drivers)
 * @param rootCid current MST root CID
 * @param sorted deduplicated, ascending-sorted prepared ops
 * @param maxSetHeight highest `set` op height, or `-1` if there are no `set` ops
 * @returns mutation outcome with new root, new blocks, and retired node CIDs
 * @internal
 */
export const applyPreparedOpsSync = (
	loader: MutationLoader,
	rootCid: CidLink,
	sorted: readonly PreparedMstOp[],
	maxSetHeight: number,
): MutationOutcome => {
	const len = sorted.length;
	if (len === 0) {
		return {
			root: rootCid,
			changed: false,
			newBlocks: new BlockMap(),
			removedNodes: [],
			newNodes: new CidMap(),
		};
	}

	const staged = new CidMap<MSTNode>();
	const loadedFromBase = new CidSet();
	const retired = new CidMap<CidLink>();

	const load = (cid: CidLink): MSTNode => {
		const raw = assertDagCborCid(cid);
		const local = staged.get(raw);
		if (local !== undefined) {
			return local;
		}

		const node = loader.load(cid);
		loadedFromBase.add(raw);
		return node;
	};

	const stage = (node: MSTNode): MSTNode => {
		staged.set(CID.toLinkBytes(node.cid), node);
		return node;
	};

	const retire = (node: MSTNode): void => {
		const cid = node.cid;
		const raw = CID.toLinkBytes(cid);
		if (loadedFromBase.has(raw)) {
			retired.set(raw, cid);
		}
	};

	const splitOnKey = (
		nodeCid: CidLink | null,
		key: string,
		depth: number,
	): [CidLink | null, CidLink | null] => {
		if (nodeCid === null) {
			return [null, null];
		}

		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const node = load(nodeCid);
		const height = node.height;
		const idx = node.lowerBound(key);
		const [lsub, rsub] = splitOnKey(node.subtrees[idx]!, key, nextDepth);

		// if the split falls completely to one side without altering that edge subtree, reuse `nodeCid` as-is
		if (idx === node.keys.length && rsub === null && isSameNullableCidLink(lsub, node.subtrees[idx]!)) {
			return [nodeCid, null];
		}
		if (idx === 0 && lsub === null && isSameNullableCidLink(rsub, node.subtrees[0]!)) {
			return [null, nodeCid];
		}

		retire(node);

		const leftNode = MSTNode._trusted(
			node.keys.slice(0, idx),
			node.values.slice(0, idx),
			[...node.subtrees.slice(0, idx), lsub],
			height,
		);
		const leftCid = leftNode.isEmpty ? null : stage(leftNode).cid;

		const rightNode = MSTNode._trusted(
			node.keys.slice(idx),
			node.values.slice(idx),
			[rsub, ...node.subtrees.slice(idx + 1)],
			height,
		);
		const rightCid = rightNode.isEmpty ? null : stage(rightNode).cid;

		return [leftCid, rightCid];
	};

	const merge = (leftCid: CidLink | null, rightCid: CidLink | null, depth: number): CidLink | null => {
		if (leftCid === null) {
			return rightCid;
		}
		if (rightCid === null) {
			return leftCid;
		}

		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const left = load(leftCid);
		const right = load(rightCid);

		const leftHeight = left.height;
		const rightHeight = right.height;

		if (left.keys.length > 0 && right.keys.length > 0 && leftHeight !== rightHeight) {
			throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
		}

		retire(left);
		retire(right);

		const mergedBoundary = merge(left.subtrees[left.subtrees.length - 1]!, right.subtrees[0]!, nextDepth);

		const merged = MSTNode._trusted(
			[...left.keys, ...right.keys],
			[...left.values, ...right.values],
			[...left.subtrees.slice(0, -1), mergedBoundary, ...right.subtrees.slice(1)],
			left.keys.length > 0 ? leftHeight : rightHeight,
		);

		return merged.isEmpty ? null : stage(merged).cid;
	};

	const squashTop = (node: MSTNode, height: number): MSTNode => {
		let cur = node;
		let expected = height;

		while (cur.keys.length === 0) {
			const subtree = cur.subtrees[0]!;
			if (subtree === null) {
				return cur;
			}

			retire(cur);
			cur = load(subtree);
			expected--;

			if (expected < 0 || cur.isEmpty) {
				throw new InvalidMstNodeError(`mst subtree below height 0`);
			}
		}

		// subtrees handed back as-is by a merge haven't been compared against their parent's height yet
		if (cur.height !== expected) {
			throw new InvalidMstNodeError(
				`inconsistent mst subtree height; got=${cur.height}; expected=${expected}`,
			);
		}

		return cur;
	};

	const applyAt = (
		node: MSTNode | null,
		height: number,
		lo: number,
		hi: number,
		depth: number,
	): CidLink | null => {
		if (depth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
		}

		if (node !== null && node.keys.length > 0 && node.height !== height) {
			throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
		}

		const oldKeys = node !== null ? node.keys : EMPTY_STRINGS;
		const oldVals = node !== null ? node.values : EMPTY_CIDS;
		const oldSubs = node !== null ? node.subtrees : EMPTY_SUBTREES;
		const oldLen = oldKeys.length;

		const newKeys: string[] = [];
		const newVals: CidLink[] = [];
		const newSubs: (CidLink | null)[] = [];

		let oi = 0;
		let opi = lo;
		let nextAtLevel = lo;
		let curSub: CidLink | null = oldSubs[0]!;
		let changed = node === null;

		const applyToSub = (subCid: CidLink | null, subLo: number, subHi: number): CidLink | null => {
			if (
				subLo >= subHi ||
				height <= 0 ||
				!hasOpAtOrBelow(sorted, subLo, subHi, height - 1, subCid === null)
			) {
				return subCid;
			}

			const subNode = subCid !== null ? load(subCid) : null;
			return applyAt(subNode, height - 1, subLo, subHi, depth + 1);
		};

		while (opi < hi) {
			const oldKey = oi < oldLen ? oldKeys[oi]! : null;

			if (nextAtLevel < opi) {
				nextAtLevel = opi;
			}
			nextAtLevel = advanceToOpAtHeight(sorted, nextAtLevel, hi, height, oldKey);

			const hasOpAtLevel = nextAtLevel < hi;
			const opKey = hasOpAtLevel ? sorted[nextAtLevel]!.key : '';

			if (oldKey !== null && (!hasOpAtLevel || oldKey < opKey)) {
				let splitIdx = opi;
				while (splitIdx < nextAtLevel && sorted[splitIdx]!.key < oldKey) {
					splitIdx++;
				}

				const updatedSub = applyToSub(curSub, opi, splitIdx);
				if (!isSameNullableCidLink(updatedSub, curSub)) {
					changed = true;
				}
				opi = splitIdx;

				newSubs.push(updatedSub);
				newKeys.push(oldKey);
				newVals.push(oldVals[oi]!);
				curSub = oldSubs[oi + 1]!;
				oi++;
			} else if (oldKey !== null && hasOpAtLevel && oldKey === opKey) {
				const op = sorted[nextAtLevel]!;
				const updatedLeft = applyToSub(curSub, opi, nextAtLevel);
				if (!isSameNullableCidLink(updatedLeft, curSub)) {
					changed = true;
				}
				opi = nextAtLevel + 1;

				if (op.action === 'set') {
					if (!isSameCidLink(oldVals[oi]!, op.value)) {
						changed = true;
					}

					newSubs.push(updatedLeft);
					newKeys.push(oldKey);
					newVals.push(op.value);
					curSub = oldSubs[oi + 1]!;
				} else {
					changed = true;
					curSub = merge(updatedLeft, oldSubs[oi + 1]!, depth);
				}
				oi++;
			} else if (hasOpAtLevel) {
				const op = sorted[nextAtLevel]!;
				if (op.action !== 'set') {
					throw new Error(`unexpected delete op at height=${height}; key=${op.key}`);
				}
				changed = true;

				const [lHalf, rHalf] = splitOnKey(curSub, op.key, depth);
				const updatedLeft = applyToSub(lHalf, opi, nextAtLevel);
				opi = nextAtLevel + 1;

				newSubs.push(updatedLeft);
				newKeys.push(op.key);
				newVals.push(op.value);
				curSub = rHalf;
			} else {
				const updatedLast = applyToSub(curSub, opi, hi);
				if (!isSameNullableCidLink(updatedLast, curSub)) {
					changed = true;
				}
				curSub = updatedLast;
				opi = hi;
			}
		}

		if (!changed && node !== null) {
			return node.cid;
		}

		if (node !== null) {
			retire(node);
		}

		while (oi < oldLen) {
			newSubs.push(curSub);
			newKeys.push(oldKeys[oi]!);
			newVals.push(oldVals[oi]!);
			curSub = oldSubs[oi + 1]!;
			oi++;
		}
		newSubs.push(curSub);

		if (newKeys.length === 0 && newSubs[0] === null) {
			return null;
		}

		return stage(MSTNode._trusted(newKeys, newVals, newSubs, newKeys.length > 0 ? height : null)).cid;
	};

	const root = load(rootCid);
	let newRootCid: CidLink;

	if (root.isEmpty) {
		if (maxSetHeight < 0) {
			newRootCid = rootCid;
		} else {
			retire(root);
			newRootCid = applyAt(null, maxSetHeight, 0, len, 0)!;
		}
	} else {
		let curNode: MSTNode = root;
		let curHeight = root.requireHeight();

		if (maxSetHeight > curHeight) {
			if (maxSetHeight - curHeight > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; height=${maxSetHeight}`);
			}

			while (curHeight < maxSetHeight) {
				const childCid = curNode === root ? root.cid : stage(curNode).cid;
				curNode = MSTNode._trusted([], [], [childCid], null);
				curHeight++;
			}
		}

		const updatedCid = applyAt(curNode, curHeight, 0, len, 0);
		const finalNode = updatedCid === null ? stage(MSTNode.empty()) : squashTop(load(updatedCid), curHeight);
		newRootCid = finalNode.cid;
	}

	if (isSameCidLink(newRootCid, rootCid)) {
		return {
			root: rootCid,
			changed: false,
			newBlocks: new BlockMap(),
			removedNodes: [],
			newNodes: new CidMap(),
		};
	}

	// collect only staged nodes reachable from `newRootCid` (drops intermediate split/wrapper nodes)
	const newNodes = new CidMap<MSTNode>();
	const stack: CidLink[] = [newRootCid];

	while (stack.length > 0) {
		const cid = stack.pop()!;
		const raw = CID.toLinkBytes(cid);
		if (newNodes.has(raw)) {
			continue;
		}

		const node = staged.get(raw);
		if (node === undefined) {
			continue;
		}

		newNodes.set(raw, node);
		const subs = node.subtrees;
		for (let i = 0, sl = subs.length; i < sl; i++) {
			const sub = subs[i]!;
			if (sub !== null) {
				stack.push(sub);
			}
		}
	}

	// cancel out any node that was both retired and recreated identically
	const newBlocks = new BlockMap();
	for (const [raw, node] of newNodes.rawEntries()) {
		if (retired.delete(raw)) {
			continue;
		}
		newBlocks.set(node.cid, node.bytes);
	}

	const removedNodes: CidLink[] = [];
	for (const [, cid] of retired.rawEntries()) {
		removedNodes.push(cid);
	}

	return {
		root: newRootCid,
		changed: true,
		newBlocks,
		removedNodes,
		newNodes,
	};
};

// #region compacted overlay block sources

const OVERLAY_COMPACT_RADIX = 8;
const EMPTY_RAW: readonly Uint8Array[] = [];

interface OverlayLayer {
	readonly blocks: BlockMap | CidMap<Uint8Array>;
	readonly retiredCids: readonly CidLink[];
	readonly retiredRaw: readonly Uint8Array[];
	readonly tier: number;
}

const getLayerBlock = (layer: OverlayLayer, raw: Uint8Array): Uint8Array | null => {
	const blocks = layer.blocks;
	if (blocks instanceof BlockMap) {
		return blocks._getRaw(raw);
	}
	return blocks.get(raw) ?? null;
};

const mergeOverlayRun = (
	layers: readonly OverlayLayer[],
	start: number,
	tier: number,
	isBottom: boolean,
): OverlayLayer => {
	const merged = new CidMap<Uint8Array>();
	let retired: CidMap<true> | null = null;

	// walk newest-to-oldest so newer writes win and retired blocks are dropped in a single pass
	for (let i = layers.length - 1; i >= start; i--) {
		const layer = layers[i]!;
		const entries = layer.blocks instanceof BlockMap ? layer.blocks._rawEntries() : layer.blocks.rawEntries();

		for (const [raw, bytes] of entries) {
			if (retired !== null && retired.delete(raw)) {
				continue;
			}
			if (!merged.has(raw)) {
				merged.set(raw, bytes);
			}
		}

		const cids = layer.retiredCids;
		for (let j = 0, cl = cids.length; j < cl; j++) {
			const raw = CID.toLinkBytes(cids[j]!);
			if (!merged.has(raw)) {
				retired ??= new CidMap();
				retired.set(raw, true);
			}
		}

		const raws = layer.retiredRaw;
		for (let j = 0, rl = raws.length; j < rl; j++) {
			const raw = raws[j]!;
			if (!merged.has(raw)) {
				retired ??= new CidMap();
				retired.set(raw, true);
			}
		}
	}

	let retiredRaw: readonly Uint8Array[] = EMPTY_RAW;
	if (!isBottom && retired !== null && retired.size > 0) {
		const out: Uint8Array[] = [];
		for (const [raw] of retired.rawEntries()) {
			out.push(raw);
		}
		retiredRaw = out;
	}

	return {
		blocks: merged,
		retiredCids: EMPTY_CIDS,
		retiredRaw,
		tier,
	};
};

const extendOverlayLayers = (
	existing: readonly OverlayLayer[],
	blocks: BlockMap,
	retired: readonly CidLink[],
): OverlayLayer[] => {
	if (existing.length === 0) {
		return [{ blocks, retiredCids: EMPTY_CIDS, retiredRaw: EMPTY_RAW, tier: 0 }];
	}

	const layers = existing.slice();
	layers.push({ blocks, retiredCids: retired, retiredRaw: EMPTY_RAW, tier: 0 });

	// radix-8 tier compaction: 0 merges for <= 7 chained applies, O(log N) layers, and prunes superseded blocks
	while (layers.length >= OVERLAY_COMPACT_RADIX) {
		const topTier = layers[layers.length - 1]!.tier;
		const start = layers.length - OVERLAY_COMPACT_RADIX;
		if (layers[start]!.tier !== topTier) {
			break;
		}

		const merged = mergeOverlayRun(layers, start, topTier + 1, start === 0);
		layers.length = start;
		layers.push(merged);
	}

	return layers;
};

/**
 * size-tiered read-only overlay over a {@link SyncBlockSource}; keeps lookup depth O(log D) and prunes
 * superseded intermediate blocks across chained unpersisted {@link Mst.apply} calls
 *
 * @internal
 */
export class OverlaySyncSource implements SyncBlockSource {
	readonly base: SyncBlockSource;
	readonly layers: readonly OverlayLayer[];

	constructor(base: SyncBlockSource, layers: readonly OverlayLayer[]) {
		this.base = base;
		this.layers = layers;
	}

	static extend(
		parent: SyncBlockSource,
		blocks: BlockMap,
		retired: readonly CidLink[] = EMPTY_CIDS,
	): OverlaySyncSource {
		if (parent instanceof OverlaySyncSource) {
			return new OverlaySyncSource(parent.base, extendOverlayLayers(parent.layers, blocks, retired));
		}
		return new OverlaySyncSource(parent, extendOverlayLayers([], blocks, retired));
	}

	get(cid: CidLink): Uint8Array | null {
		const raw = CID.toLinkBytes(cid);
		const layers = this.layers;
		for (let i = layers.length - 1; i >= 0; i--) {
			const bytes = getLayerBlock(layers[i]!, raw);
			if (bytes !== null) {
				return bytes;
			}
		}
		return this.base.get(cid);
	}
}

/**
 * size-tiered read-only overlay over an {@link AsyncBlockSource} that preserves `getMany` batching
 *
 * @internal
 */
export class OverlayAsyncSource implements AsyncBlockSource {
	readonly base: AsyncBlockSource;
	readonly layers: readonly OverlayLayer[];

	constructor(base: AsyncBlockSource, layers: readonly OverlayLayer[]) {
		this.base = base;
		this.layers = layers;
	}

	static extend(
		parent: AsyncBlockSource,
		blocks: BlockMap,
		retired: readonly CidLink[] = EMPTY_CIDS,
	): OverlayAsyncSource {
		if (parent instanceof OverlayAsyncSource) {
			return new OverlayAsyncSource(parent.base, extendOverlayLayers(parent.layers, blocks, retired));
		}
		return new OverlayAsyncSource(parent, extendOverlayLayers([], blocks, retired));
	}

	async get(cid: CidLink): Promise<Uint8Array | null> {
		const raw = CID.toLinkBytes(cid);
		const layers = this.layers;
		for (let i = layers.length - 1; i >= 0; i--) {
			const bytes = getLayerBlock(layers[i]!, raw);
			if (bytes !== null) {
				return bytes;
			}
		}
		return await this.base.get(cid);
	}

	async getMany(cids: readonly CidLink[]): Promise<(Uint8Array | null)[]> {
		const len = cids.length;
		const results: (Uint8Array | null)[] = Array.from({ length: len }, () => null);
		const remainingIndices: number[] = [];
		const remainingCids: CidLink[] = [];
		const layers = this.layers;
		const layerCount = layers.length;

		for (let i = 0; i < len; i++) {
			const cid = cids[i]!;
			const raw = CID.toLinkBytes(cid);
			let found: Uint8Array | null = null;
			for (let l = layerCount - 1; l >= 0; l--) {
				const bytes = getLayerBlock(layers[l]!, raw);
				if (bytes !== null) {
					found = bytes;
					break;
				}
			}

			if (found !== null) {
				results[i] = found;
			} else {
				remainingIndices.push(i);
				remainingCids.push(cid);
			}
		}

		if (remainingCids.length > 0) {
			const base = this.base;
			const fetched =
				base.getMany !== undefined
					? await base.getMany(remainingCids)
					: await Promise.all(remainingCids.map((cid) => base.get(cid)));

			for (let i = 0, rl = remainingIndices.length; i < rl; i++) {
				results[remainingIndices[i]!] = fetched[i] ?? null;
			}
		}

		return results;
	}
}

// #endregion
