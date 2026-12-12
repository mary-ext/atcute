import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { InvalidMstNodeError } from '../errors.ts';
import { BlockMap } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';

import { type PreparedMstOp, isSameCidLink } from './internal.ts';
import { MAX_MST_DEPTH, lowerBound } from './key.ts';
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

// node under construction. children are only hashed once the final shape is known, so nodes that are split,
// merged or pruned again along the way never get serialized
class Draft {
	readonly keys: string[];
	readonly values: CidLink[];
	readonly subtrees: Subtree[];
	readonly height: number;

	constructor(keys: string[], values: CidLink[], subtrees: Subtree[], height: number) {
		this.keys = keys;
		this.values = values;
		this.subtrees = subtrees;
		this.height = height;
	}
}

// untouched subtrees are passed around by reference, so comparing with `===` is enough to detect changes
type Subtree = CidLink | Draft | null;

const createDraft = (
	keys: string[],
	values: CidLink[],
	subtrees: Subtree[],
	height: number,
): Draft | null => {
	return keys.length > 0 || subtrees[0] !== null ? new Draft(keys, values, subtrees, height) : null;
};

const assertHeight = (node: MSTNode | Draft, height: number): void => {
	if (node.keys.length > 0 && node.height !== height) {
		throw new InvalidMstNodeError(`inconsistent mst subtree height; got=${node.height}; expected=${height}`);
	}
};

/**
 * applies prepared MST write operations synchronously against `loader` without mutating any external state,
 * returning the new root CID, newly created blocks, and replaced node CIDs
 *
 * @param loader synchronous node loader (may throw {@link NotLoaded} under async drivers)
 * @param rootCid current MST root CID
 * @param ops deduplicated, ascending-sorted prepared ops
 * @param maxSetHeight highest `set` op height, or `-1` if there are no `set` ops
 * @param options mutation options
 * @returns mutation outcome with new root, new blocks, and replaced node CIDs
 * @internal
 */
export const applyPreparedOps = (
	loader: MutationLoader,
	rootCid: CidLink,
	ops: readonly PreparedMstOp[],
	maxSetHeight: number,
	options: {
		/** skip checking loaded nodes against the height they're linked from */
		trusted: boolean;
	},
): MutationOutcome => {
	const { trusted } = options;

	const retired = new CidMap<CidLink>();
	const newNodes = new CidMap<MSTNode>();
	const newBlocks = new BlockMap();

	const open = (subtree: CidLink | Draft, height: number): MSTNode | Draft => {
		if (subtree instanceof Draft) {
			return subtree;
		}

		const node = loader.load(subtree);
		if (node.isEmpty) {
			throw new InvalidMstNodeError(`non-root mst node cannot be empty`);
		}
		if (height < 0) {
			throw new InvalidMstNodeError(`mst subtree below height 0`);
		}
		if (!trusted) {
			assertHeight(node, height);
		}

		return node;
	};

	const retire = (node: MSTNode | Draft): void => {
		if (node instanceof MSTNode) {
			retired.set(CID.toLinkBytes(node.cid), node.cid);
		}
	};

	const split = (subtree: Subtree, key: string, height: number): [left: Subtree, right: Subtree] => {
		if (subtree === null) {
			return [null, null];
		}

		const node = open(subtree, height);
		const { keys, values, subtrees } = node;
		const idx = lowerBound(keys, key);
		const [left, right] = split(subtrees[idx]!, key, height - 1);

		// everything falls on one side of `key`
		if (right === null && idx === keys.length) {
			return [subtree, null];
		}
		if (left === null && idx === 0) {
			return [null, subtree];
		}

		retire(node);
		return [
			createDraft(keys.slice(0, idx), values.slice(0, idx), [...subtrees.slice(0, idx), left], height),
			createDraft(keys.slice(idx), values.slice(idx), [right, ...subtrees.slice(idx + 1)], height),
		];
	};

	const merge = (leftSubtree: Subtree, rightSubtree: Subtree, height: number): Subtree => {
		if (leftSubtree === null) {
			return rightSubtree;
		}
		if (rightSubtree === null) {
			return leftSubtree;
		}

		const left = open(leftSubtree, height);
		const right = open(rightSubtree, height);
		retire(left);
		retire(right);

		const boundary = merge(left.subtrees.at(-1)!, right.subtrees[0]!, height - 1);

		return createDraft(
			[...left.keys, ...right.keys],
			[...left.values, ...right.values],
			[...left.subtrees.slice(0, -1), boundary, ...right.subtrees.slice(1)],
			height,
		);
	};

	// applies `ops[lo..hi)`, whose keys all fall within the bounds of `subtree`
	const applyAt = (subtree: Subtree, height: number, lo: number, hi: number): Subtree => {
		if (!hasOpAtOrBelow(ops, lo, hi, height, subtree === null)) {
			return subtree;
		}

		const node = subtree !== null ? open(subtree, height) : null;
		const oldKeys = node !== null ? node.keys : [];
		const oldLen = oldKeys.length;

		const keys: string[] = [];
		const values: CidLink[] = [];
		const subtrees: Subtree[] = [];
		let changed = false;

		// next existing key to copy, the subtree to the left of it, and the first op that hasn't been applied yet
		let oldIdx = 0;
		let gap: Subtree = node !== null ? node.subtrees[0]! : null;
		let start = lo;

		const applyToGap = (end: number): Subtree => {
			const updated = applyAt(gap, height - 1, start, end);
			if (updated !== gap) {
				changed = true;
			}

			start = end;
			return updated;
		};

		// copies existing keys up to `until`, applying any of the ops before `end` that fall in between
		const copyKeys = (until: string | null, end: number): void => {
			for (; oldIdx < oldLen; oldIdx++) {
				const key = oldKeys[oldIdx]!;
				if (until !== null && key >= until) {
					break;
				}

				let mid = start;
				while (mid < end && ops[mid]!.key < key) {
					mid++;
				}

				subtrees.push(applyToGap(mid));
				keys.push(key);
				values.push(node!.values[oldIdx]!);
				gap = node!.subtrees[oldIdx + 1]!;
			}
		};

		for (let i = lo; i < hi; i++) {
			const op = ops[i]!;
			if (op.height !== height) {
				continue;
			}

			copyKeys(op.key, i);

			const exists = oldIdx < oldLen && oldKeys[oldIdx] === op.key;

			if (op.action === 'set') {
				let right: Subtree;
				if (exists) {
					if (!isSameCidLink(node!.values[oldIdx]!, op.value)) {
						changed = true;
					}
					right = node!.subtrees[++oldIdx]!;
				} else {
					changed = true;
					[gap, right] = split(gap, op.key, height - 1);
				}

				subtrees.push(applyToGap(i));
				keys.push(op.key);
				values.push(op.value);
				gap = right;
				start = i + 1;
			} else if (exists) {
				changed = true;
				gap = merge(applyToGap(i), node!.subtrees[++oldIdx]!, height - 1);
				start = i + 1;
			}
		}

		copyKeys(null, hi);
		subtrees.push(applyToGap(hi));

		if (!changed) {
			return subtree;
		}
		if (node !== null) {
			retire(node);
		}

		return createDraft(keys, values, subtrees, height);
	};

	const seal = (subtree: Subtree): CidLink | null => {
		if (!(subtree instanceof Draft)) {
			return subtree;
		}

		const { keys, values, height } = subtree;
		const node = MSTNode._trusted(keys, values, subtree.subtrees.map(seal), height);
		const raw = CID.toLinkBytes(node.cid);

		newNodes.set(raw, node);
		// nodes that were replaced and then recreated identically are neither new nor removed
		if (!retired.delete(raw)) {
			newBlocks.set(node.cid, node.bytes);
		}

		return node.cid;
	};

	const root = loader.load(rootCid);

	let top: Subtree;
	let height: number;

	if (root.isEmpty) {
		top = applyAt(null, maxSetHeight, 0, ops.length);
		height = maxSetHeight;

		if (top !== null) {
			retire(root);
		}
	} else {
		const rootHeight = root.requireHeight();
		if (maxSetHeight - rootHeight > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; height=${maxSetHeight}`);
		}

		top = rootCid;
		for (height = rootHeight; height < maxSetHeight; height++) {
			top = new Draft([], [], [top], height + 1);
		}

		top = applyAt(top, height, 0, ops.length);
	}

	if (top === rootCid || (top === null && root.isEmpty)) {
		return {
			root: rootCid,
			changed: false,
			newBlocks,
			removedNodes: [],
			newNodes,
		};
	}

	// prune keyless nodes left at the top
	while (top !== null) {
		const node = open(top, height);
		if (node.keys.length > 0) {
			// this could be an existing subtree that was never compared against its parent
			assertHeight(node, height);
			break;
		}

		retire(node);
		top = node.subtrees[0]!;
		height--;
	}

	let newRoot = seal(top);
	if (newRoot === null) {
		const empty = MSTNode.empty();

		newRoot = empty.cid;
		newNodes.set(CID.toLinkBytes(empty.cid), empty);
		newBlocks.set(empty.cid, empty.bytes);
	}

	const removedNodes: CidLink[] = [];
	for (const [, cid] of retired.rawEntries()) {
		removedNodes.push(cid);
	}

	return {
		root: newRoot,
		changed: true,
		newBlocks,
		removedNodes,
		newNodes,
	};
};

// checks for ops in `ops[lo..hi)` that could affect a subtree at `height`. deleting from an empty one is a no-op
const hasOpAtOrBelow = (
	ops: readonly PreparedMstOp[],
	lo: number,
	hi: number,
	height: number,
	isEmpty: boolean,
): boolean => {
	for (let i = lo; i < hi; i++) {
		const op = ops[i]!;
		if (op.height <= height && (!isEmpty || op.action === 'set')) {
			return true;
		}
	}

	return false;
};
