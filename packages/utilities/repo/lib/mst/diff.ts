import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { VisitedCidError } from '../errors.ts';
import { BlockMap } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';

import { isSameCidLink } from './internal.ts';
import type { MSTNode } from './node.ts';
import { type NodePosition, childPosition, rootPosition, validateChildNode } from './position.ts';
import type { MstDiffResult, RecordDelta } from './types.ts';

interface DiffCursor {
	cid: CidLink;
	position: NodePosition;
}

// one of the trees being compared
interface DiffSide {
	readonly trusted: boolean;
	/** nodes only in this tree */
	readonly nodes: CidMap<MSTNode>;
	/** nodes left to load, all of them at `height` */
	frontier: DiffCursor[];
	height: number;
}

/**
 * tree comparison that leaves the I/O to its callers, going through both trees one layer at a time
 *
 * nodes shared by both trees are at the same height in each, as that's determined by their keys. their parent
 * is either shared as well, in which case they're never reached, or it's different in both trees and they're
 * reached at the same time. dropping the nodes that show up on both sides of a layer is therefore enough to
 * be left with exactly the ones that differ.
 *
 * the nodes in {@link TreeDiff.base} and {@link TreeDiff.target} have to be loaded and passed to
 * {@link TreeDiff.advance} until {@link TreeDiff.done}.
 *
 * @internal
 */
export class TreeDiff {
	readonly #base: DiffSide;
	readonly #target: DiffSide;

	/**
	 * creates a new comparison
	 *
	 * @param base base tree
	 * @param target target tree
	 */
	constructor(base: { root: MSTNode; trusted: boolean }, target: { root: MSTNode; trusted: boolean }) {
		this.#base = createSide(base);
		this.#target = createSide(target);
		this.#dropShared();
	}

	/** whether the comparison is complete */
	get done(): boolean {
		return this.#base.frontier.length === 0 && this.#target.frontier.length === 0;
	}

	/** nodes to load from the base tree, empty while the target tree is taller */
	get base(): readonly DiffCursor[] {
		return this.#base.height >= this.#target.height ? this.#base.frontier : [];
	}

	/** nodes to load from the target tree, empty while the base tree is taller */
	get target(): readonly DiffCursor[] {
		return this.#target.height >= this.#base.height ? this.#target.frontier : [];
	}

	/**
	 * continues the comparison into the next layer
	 *
	 * @param baseNodes loaded nodes for {@link TreeDiff.base}
	 * @param targetNodes loaded nodes for {@link TreeDiff.target}
	 * @throws {InvalidMstNodeError} if a node is invalid for its position
	 * @throws {VisitedCidError} if a node is linked more than once at the same layer
	 */
	advance(baseNodes: readonly MSTNode[], targetNodes: readonly MSTNode[]): void {
		const base = this.#base;
		const target = this.#target;
		const height = Math.max(base.height, target.height);

		if (base.height === height) {
			advanceSide(base, baseNodes);
		}
		if (target.height === height) {
			advanceSide(target, targetNodes);
		}

		this.#dropShared();
	}

	/**
	 * returns the differences found
	 *
	 * @returns new node blocks, removed node CIDs, and record deltas
	 */
	result(): MstDiffResult {
		const newBlocks = new BlockMap();
		for (const [, node] of this.#target.nodes.rawEntries()) {
			newBlocks.set(node.cid, node.bytes);
		}

		const removedNodes: CidLink[] = [];
		for (const [, node] of this.#base.nodes.rawEntries()) {
			removedNodes.push(node.cid);
		}

		return {
			newBlocks,
			removedNodes,
			ops: computeRecordDeltas(this.#target.nodes, this.#base.nodes),
		};
	}

	#dropShared(): void {
		const base = this.#base;
		const target = this.#target;
		if (base.height !== target.height || base.frontier.length === 0 || target.frontier.length === 0) {
			return;
		}

		// nodes that are linked more than once fail validation when they're entered, but these never will be
		const isShared = new CidMap<boolean>();
		for (const { cid } of base.frontier) {
			const raw = CID.toLinkBytes(cid);
			if (isShared.has(raw)) {
				throw new VisitedCidError(cid.$link);
			}

			isShared.set(raw, false);
		}

		target.frontier = target.frontier.filter(({ cid }) => {
			const raw = CID.toLinkBytes(cid);
			const state = isShared.get(raw);
			if (state === undefined) {
				return true;
			}
			if (state) {
				throw new VisitedCidError(cid.$link);
			}

			isShared.set(raw, true);
			return false;
		});

		base.frontier = base.frontier.filter(({ cid }) => !isShared.get(CID.toLinkBytes(cid)));
	}
}

const createSide = ({ root, trusted }: { root: MSTNode; trusted: boolean }): DiffSide => {
	const nodes = new CidMap<MSTNode>();

	// empty trees have nothing in common with others, and the node isn't valid anywhere but at the root
	if (root.isEmpty) {
		nodes.set(CID.toLinkBytes(root.cid), root);
		return { trusted, nodes, frontier: [], height: -1 };
	}

	const position = rootPosition(root);
	return { trusted, nodes, frontier: [{ cid: root.cid, position }], height: position.height };
};

// moves `side` on to its next layer in place, given the loaded nodes for its frontier
const advanceSide = (side: DiffSide, nodes: readonly MSTNode[]): void => {
	const frontier = side.frontier;
	const next: DiffCursor[] = [];

	for (let i = 0, len = frontier.length; i < len; i++) {
		const { cid, position } = frontier[i]!;
		const node = nodes[i]!;

		validateChildNode(node, position, { trusted: side.trusted });
		side.nodes.set(CID.toLinkBytes(cid), node);

		const subtrees = node.subtrees;
		for (let j = 0, sl = subtrees.length; j < sl; j++) {
			const subtree = subtrees[j]!;
			if (subtree !== null) {
				next.push({ cid: subtree, position: childPosition(node, position, j) });
			}
		}
	}

	side.frontier = next;
	side.height--;
};

const computeRecordDeltas = (created: CidMap<MSTNode>, deleted: CidMap<MSTNode>): RecordDelta[] => {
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
				ops.push({ action: 'create', key, value });
			} else {
				deletedKv.delete(key);
				if (!isSameCidLink(prev, value)) {
					ops.push({ action: 'update', key, prev, value });
				}
			}
		}
	}

	for (const [key, prev] of deletedKv) {
		ops.push({ action: 'delete', key, prev });
	}

	ops.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	return ops;
};
