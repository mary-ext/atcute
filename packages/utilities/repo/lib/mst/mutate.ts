import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { InvalidMstNodeError } from '../errors.ts';
import { BlockMap } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';

import { type PreparedMstOp, isSameCidLink } from './internal.ts';
import { MAX_MST_DEPTH, PATH_MAX, PATH_MIN, lowerBound } from './key.ts';
import { MSTNode } from './node.ts';
import { type NodePosition, childPosition, validateChildNode, validateNodeHeight } from './position.ts';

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

/**
 * applies prepared MST write operations synchronously without mutating any external state, returning the new
 * root CID, newly created blocks, and replaced node CIDs
 *
 * @param load loads a node (may throw {@link NotLoaded} under async drivers)
 * @param rootCid current MST root CID
 * @param ops deduplicated, ascending-sorted prepared ops
 * @param options mutation options
 * @returns mutation outcome with new root, new blocks, and replaced node CIDs
 * @internal
 */
export const applyPreparedOps = (
	load: (cid: CidLink) => MSTNode,
	rootCid: CidLink,
	ops: readonly PreparedMstOp[],
	options: {
		/** skip checking loaded nodes against the height they're linked from */
		trusted: boolean;
	},
): MutationOutcome => {
	const { trusted } = options;

	const retired = new CidMap<CidLink>();
	const newNodes = new CidMap<MSTNode>();
	const newBlocks = new BlockMap();

	const open = (subtree: CidLink | Draft, position: NodePosition): MSTNode | Draft => {
		if (subtree instanceof Draft) {
			return subtree;
		}

		const node = load(subtree);
		validateChildNode(node, position, { trusted });

		return node;
	};

	const retire = (node: MSTNode | Draft): void => {
		if (node instanceof MSTNode) {
			retired.set(CID.toLinkBytes(node.cid), node.cid);
		}
	};

	const split = (subtree: Subtree, key: string, position: NodePosition): [left: Subtree, right: Subtree] => {
		if (subtree === null) {
			return [null, null];
		}

		const { height } = position;
		const node = open(subtree, position);
		const { keys, values, subtrees } = node;
		const idx = lowerBound(keys, key);
		const [left, right] = split(subtrees[idx]!, key, childPosition(node, position, idx));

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

	const merge = (
		leftSubtree: Subtree,
		leftPosition: NodePosition,
		rightSubtree: Subtree,
		rightPosition: NodePosition,
	): Subtree => {
		if (leftSubtree === null) {
			return rightSubtree;
		}
		if (rightSubtree === null) {
			return leftSubtree;
		}

		const left = open(leftSubtree, leftPosition);
		const right = open(rightSubtree, rightPosition);
		retire(left);
		retire(right);

		const boundary = merge(
			left.subtrees.at(-1)!,
			childPosition(left, leftPosition, left.keys.length),
			right.subtrees[0]!,
			childPosition(right, rightPosition, 0),
		);

		return createDraft(
			[...left.keys, ...right.keys],
			[...left.values, ...right.values],
			[...left.subtrees.slice(0, -1), boundary, ...right.subtrees.slice(1)],
			leftPosition.height,
		);
	};

	// applies `ops[lo..hi)`, whose keys all fall within the bounds of `subtree`
	const applyAt = (subtree: Subtree, position: NodePosition, lo: number, hi: number): Subtree => {
		const { height } = position;
		if (!hasOpAtOrBelow(ops, lo, hi, height, subtree === null)) {
			return subtree;
		}

		const node = subtree !== null ? open(subtree, position) : null;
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

		// position of `gap`, where `rpath` is the key to the right of it
		const gapPosition = (rpath: string): NodePosition => {
			return { height: height - 1, lpath: keys.at(-1) ?? position.lpath, rpath };
		};

		const applyToGap = (end: number, rpath: string): Subtree => {
			const updated = applyAt(gap, gapPosition(rpath), start, end);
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

				subtrees.push(applyToGap(mid, key));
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
					[gap, right] = split(gap, op.key, gapPosition(oldKeys[oldIdx] ?? position.rpath));
				}

				subtrees.push(applyToGap(i, op.key));
				keys.push(op.key);
				values.push(op.value);
				gap = right;
				start = i + 1;
			} else if (exists) {
				changed = true;
				gap = merge(
					applyToGap(i, op.key),
					gapPosition(op.key),
					node!.subtrees[oldIdx + 1]!,
					childPosition(node!, position, oldIdx + 1),
				);
				oldIdx++;
				start = i + 1;
			}
		}

		copyKeys(null, hi);
		subtrees.push(applyToGap(hi, position.rpath));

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

	const root = load(rootCid);

	// the resulting tree is at least this tall, or -1 if nothing is being added
	let maxSetHeight = -1;
	for (const op of ops) {
		if (op.action === 'set' && op.height > maxSetHeight) {
			maxSetHeight = op.height;
		}
	}

	const topPosition = (): NodePosition => ({ height, lpath: PATH_MIN, rpath: PATH_MAX });

	let top: Subtree;
	let height: number;

	if (root.isEmpty) {
		height = maxSetHeight;
		top = applyAt(null, topPosition(), 0, ops.length);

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

		top = applyAt(top, topPosition(), 0, ops.length);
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
		const position = topPosition();
		const node = open(top, position);
		if (node.keys.length > 0) {
			// the root's height is taken as a given from here on, so check it even for trusted trees
			if (node instanceof MSTNode) {
				validateNodeHeight(node, position);
			}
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
