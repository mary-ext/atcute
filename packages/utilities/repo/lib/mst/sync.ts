import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { InvalidMstNodeError, MissingBlockError, VisitedCidError } from '../errors.ts';
import { BlockMap, type SyncBlockSource, assertDagCborCid } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';
import { CidLruCache } from '../utils/lru.ts';

import {
	DEFAULT_CACHE_SIZE,
	EMPTY_SYNC_SOURCE,
	computeRecordDeltas,
	decodeNodeBlock,
	insertAt,
	isSameCidLink,
	removeAt,
	replaceAt,
} from './internal.ts';
import { MAX_MST_DEPTH, assertMstKey, getKeyHeight } from './key.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import type { MstDiffResult, MstOptions, MstProofResult, MstWriteOp } from './types.ts';
import {
	type MstRangeOptions,
	NodeWalker,
	type NormalizedRange,
	matchesLower,
	matchesUpper,
	normalizeRange,
	validateChildNode,
} from './walker.ts';

/**
 * synchronous, immutable Merkle Search Tree (MST) handle backed by a read-only {@link SyncBlockSource}.
 *
 * mutations (`set`, `delete`, `apply`) never write to the underlying block source; newly created nodes are
 * staged in memory and returned as a new `Mst` handle. call {@link diff} to extract `newBlocks`,
 * `removedNodes`, and record-level `ops` for persistence, and {@link clearStaged} on long-lived handles after
 * persisting to release staged memory while keeping the read cache warm.
 */
export class Mst {
	readonly #source: SyncBlockSource;
	readonly #root: CidLink;
	readonly #verifyBlocks: boolean;
	readonly #trusted: boolean;
	readonly #cache: CidLruCache<MSTNode>;
	readonly #staged: CidMap<MSTNode>;

	private constructor(
		source: SyncBlockSource,
		root: CidLink,
		verifyBlocks: boolean,
		trusted: boolean,
		cache: CidLruCache<MSTNode>,
		staged: CidMap<MSTNode>,
	) {
		this.#source = source;
		this.#root = root;
		this.#verifyBlocks = verifyBlocks;
		this.#trusted = trusted;
		this.#cache = cache;
		this.#staged = staged;
	}

	/**
	 * opens an MST rooted at `root` over a synchronous block source
	 *
	 * @param source synchronous read-only block source
	 * @param root CID link of the root MST node
	 * @param options verification, trust, and cache options
	 * @returns a new {@link Mst} handle
	 */
	static open(source: SyncBlockSource, root: CidLink, options?: MstOptions): Mst {
		assertDagCborCid(root);

		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;

		return new Mst(source, root, verifyBlocks, trusted, new CidLruCache(cacheSize), new CidMap());
	}

	/**
	 * creates an empty MST handle with the canonical empty root pre-staged in memory
	 *
	 * @param source optional synchronous read-only block source (defaults to an empty source)
	 * @param options verification, trust, and cache options
	 * @returns an empty {@link Mst} handle
	 */
	static empty(source: SyncBlockSource = EMPTY_SYNC_SOURCE, options?: MstOptions): Mst {
		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;

		const emptyNode = MSTNode.empty();
		const staged = new CidMap<MSTNode>();
		staged.set(CID.toLinkBytes(EMPTY_NODE_CID), emptyNode);

		return new Mst(source, EMPTY_NODE_CID, verifyBlocks, trusted, new CidLruCache(cacheSize), staged);
	}

	/** CID link of the current root MST node */
	get root(): CidLink {
		return this.#root;
	}

	/**
	 * returns a new handle pointing to the same root with an empty staged node map, keeping the shared bounded
	 * LRU read cache warm. call this after persisting `diff().newBlocks` to prevent staged maps from growing in
	 * long-lived processes.
	 *
	 * @returns a new {@link Mst} handle with no staged nodes
	 */
	clearStaged(): Mst {
		return new Mst(this.#source, this.#root, this.#verifyBlocks, this.#trusted, this.#cache, new CidMap());
	}

	/**
	 * looks up the value CID for a key
	 *
	 * @param key full MST key (`collection/rkey`)
	 * @returns record value CID if present, or null if absent
	 * @throws {InvalidMstKeyError} if `key` is not a valid MST key
	 * @throws {MissingBlockError} if a required MST node block is missing
	 * @throws {BlockMismatchError} if block verification is enabled and a block fails hash verification
	 * @throws {InvalidMstNodeError} if a descended node violates structural invariants
	 */
	get(key: string): CidLink | null {
		return this.#findPath(key, null);
	}

	/**
	 * inserts or updates a key-value pair, returning a new immutable {@link Mst} handle
	 *
	 * @param key full MST key (`collection/rkey`)
	 * @param value record value CID
	 * @returns updated {@link Mst} handle (or `this` if unchanged)
	 * @throws {InvalidMstKeyError} if `key` is not a valid MST key
	 */
	set(key: string, value: CidLink): Mst {
		assertMstKey(key);

		const root = this.#load(this.#root);
		const keyHeight = getKeyHeight(key);

		const newRoot = root.isEmpty
			? this.#putHere(root, key, value, keyHeight, 0)
			: this.#putRecursive(root, key, value, keyHeight, root.requireHeight(), 0);

		const newCid = newRoot.cid;
		if (isSameCidLink(newCid, this.#root)) {
			return this;
		}

		return this.#withRoot(newCid);
	}

	/**
	 * deletes a key from the tree, returning a new immutable {@link Mst} handle
	 *
	 * @param key full MST key (`collection/rkey`)
	 * @returns updated {@link Mst} handle (or `this` if the key was not present)
	 * @throws {InvalidMstKeyError} if `key` is not a valid MST key
	 */
	delete(key: string): Mst {
		assertMstKey(key);

		const root = this.#load(this.#root);
		if (root.isEmpty) {
			return this;
		}

		const result = this.#deleteRecursive(root, key, getKeyHeight(key), root.requireHeight(), 0);
		const finalNode = result === null ? this.#stage(MSTNode.empty()) : this.#squashTop(result, 0);

		const newCid = finalNode.cid;
		if (isSameCidLink(newCid, this.#root)) {
			return this;
		}

		return this.#withRoot(newCid);
	}

	/**
	 * applies a sequence of `set` and `delete` operations in order
	 *
	 * @param ops iterable of write operations
	 * @returns updated {@link Mst} handle
	 */
	apply(ops: Iterable<MstWriteOp>): Mst {
		let current: Mst | undefined;
		for (const op of ops) {
			const base = current ?? this;
			switch (op.type) {
				case 'set': {
					current = base.set(op.key, op.value);
					break;
				}
				case 'delete': {
					current = base.delete(op.key);
					break;
				}
			}
		}

		return current ?? this;
	}

	/**
	 * iterates over `[key, value]` entries in ascending or descending order, optionally bounded by prefix,
	 * `gt`/`gte`/`lt`/`lte`, and `limit`
	 *
	 * @param options optional range, direction, and limit filters
	 * @returns iterator yielding `[key, value]` pairs
	 * @throws {VisitedCidError} if the tree contains cycles or shared subtrees
	 * @throws {InvalidMstNodeError} if a node violates structural invariants
	 */
	*entries(options?: MstRangeOptions): IterableIterator<[key: string, value: CidLink]> {
		const range = normalizeRange(options);
		if (range === null) {
			return;
		}

		const root = this.#load(this.#root);
		if (root.isEmpty) {
			return;
		}

		const rootHeight = root.requireHeight();
		const visited = new CidMap<boolean>();
		visited.set(CID.toLinkBytes(this.#root), true);

		const state = { yielded: 0 };

		if (range.reverse) {
			yield* this.#walkRangeReverse(
				root,
				rootHeight,
				NodeWalker.PATH_MIN,
				NodeWalker.PATH_MAX,
				0,
				range,
				visited,
				state,
			);
		} else {
			yield* this.#walkRangeForward(
				root,
				rootHeight,
				NodeWalker.PATH_MIN,
				NodeWalker.PATH_MAX,
				0,
				range,
				visited,
				state,
			);
		}
	}

	/**
	 * iterates over all MST nodes in pre-order traversal
	 *
	 * @returns iterator yielding {@link MSTNode} instances
	 * @throws {VisitedCidError} if the tree contains cycles or shared subtrees
	 * @throws {InvalidMstNodeError} if a node violates structural invariants
	 */
	*nodes(): IterableIterator<MSTNode> {
		const root = this.#load(this.#root);
		const visited = new CidMap<boolean>();
		visited.set(CID.toLinkBytes(this.#root), true);

		yield root;
		if (root.isEmpty) {
			return;
		}

		yield* this.#walkNodes(root, root.requireHeight(), NodeWalker.PATH_MIN, NodeWalker.PATH_MAX, 0, visited);
	}

	/**
	 * builds a single-key inclusion or exclusion proof containing every MST node along the descended path
	 *
	 * @param key full MST key (`collection/rkey`)
	 * @returns the value CID (or null if absent) and the MST proof blocks
	 * @throws {InvalidMstKeyError} if `key` is not a valid MST key
	 */
	proof(key: string): MstProofResult {
		const blocks = new BlockMap();
		const value = this.#findPath(key, blocks);
		return { value, blocks };
	}

	/**
	 * builds an order-independent Sync v1.1 covering proof for `key` (path to `key`, plus the rightmost spine
	 * of its left sibling and leftmost spine of its right sibling when present)
	 *
	 * @param key full MST key (`collection/rkey`)
	 * @returns {@link BlockMap} of covering MST node blocks
	 * @throws {InvalidMstKeyError} if `key` is not a valid MST key
	 */
	coveringProof(key: string): BlockMap {
		assertMstKey(key);

		const blocks = new BlockMap();
		const root = this.#load(this.#root);
		blocks.set(root.cid, root.bytes);

		if (root.isEmpty) {
			return blocks;
		}

		this.#collectCovering(
			root,
			key,
			root.requireHeight(),
			NodeWalker.PATH_MIN,
			NodeWalker.PATH_MAX,
			0,
			blocks,
		);
		return blocks;
	}

	/**
	 * computes the structural and record-level difference between `this` (base) and `other` (target). transient
	 * intermediate nodes staged during multi-step mutations are automatically excluded.
	 *
	 * @param other target MST state to diff against
	 * @returns newly reachable node blocks, removed node CIDs, and sorted record deltas
	 * @throws {VisitedCidError} if either tree contains cycles or shared subtrees
	 */
	diff(other: Mst): MstDiffResult {
		if (isSameCidLink(this.#root, other.#root)) {
			return {
				newBlocks: new BlockMap(),
				removedNodes: [],
				ops: [],
			};
		}

		const created = new CidMap<MSTNode>();
		const deleted = new CidMap<MSTNode>();
		const visitedA = new CidMap<boolean>();
		const visitedB = new CidMap<boolean>();

		const rootA = this.#load(this.#root);
		const rootB = other.#load(other.#root);

		visitedA.set(CID.toLinkBytes(this.#root), true);
		visitedB.set(CID.toLinkBytes(other.#root), true);

		if (rootA.isEmpty) {
			deleted.set(CID.toLinkBytes(rootA.cid), rootA);
			other.#collectSubtree(
				rootB,
				rootB.requireHeight(),
				NodeWalker.PATH_MIN,
				NodeWalker.PATH_MAX,
				0,
				created,
				visitedB,
			);
		} else if (rootB.isEmpty) {
			created.set(CID.toLinkBytes(rootB.cid), rootB);
			this.#collectSubtree(
				rootA,
				rootA.requireHeight(),
				NodeWalker.PATH_MIN,
				NodeWalker.PATH_MAX,
				0,
				deleted,
				visitedA,
			);
		} else {
			const walkerA = NodeWalker.create(rootA);
			const walkerB = NodeWalker.create(rootB);

			Mst.#diffWalkers(this, other, walkerA, walkerB, created, deleted, visitedA, visitedB);
		}

		// remove nodes that appeared in both sets (e.g. when one tree is a subtree of the other)
		const common: Uint8Array[] = [];
		for (const [cidBytes] of created.rawEntries()) {
			if (deleted.has(cidBytes)) {
				common.push(cidBytes);
			}
		}
		for (let i = 0, len = common.length; i < len; i++) {
			const cidBytes = common[i]!;
			created.delete(cidBytes);
			deleted.delete(cidBytes);
		}

		const newBlocks = new BlockMap();
		for (const [, node] of created.rawEntries()) {
			newBlocks.set(node.cid, node.bytes);
		}

		const removedNodes: CidLink[] = [];
		for (const [cidBytes] of deleted.rawEntries()) {
			removedNodes.push(new CID.CidLinkWrapper(cidBytes));
		}

		const ops = computeRecordDeltas(created, deleted);

		return {
			newBlocks,
			removedNodes,
			ops,
		};
	}

	/**
	 * performs full structural verification of the entire tree, checking key syntax, ordering, prefix
	 * compaction, layer heights, cross-node key bounds, depth limits, and absence of cycles/shared subtrees.
	 * always enforces structural validation even if the handle was opened with `trusted: true`.
	 *
	 * @throws {VisitedCidError} if the tree contains cycles or shared subtrees
	 * @throws {InvalidMstNodeError} if any node violates MST structural invariants
	 * @throws {MissingBlockError} if any referenced node block is missing
	 * @throws {BlockMismatchError} if block verification is enabled and a block fails hash verification
	 */
	verify(): void {
		const root = this.#load(this.#root);
		if (root.isEmpty) {
			return;
		}

		const visited = new CidMap<boolean>();
		visited.set(CID.toLinkBytes(this.#root), true);

		this.#verifySubtree(root, root.requireHeight(), NodeWalker.PATH_MIN, NodeWalker.PATH_MAX, 0, visited);
	}

	// #region internal helpers

	#withRoot(root: CidLink): Mst {
		return new Mst(this.#source, root, this.#verifyBlocks, this.#trusted, this.#cache, this.#staged);
	}

	#stage(node: MSTNode): MSTNode {
		const cidBytes = CID.toLinkBytes(node.cid);
		this.#staged.set(cidBytes, node);
		return node;
	}

	#load(cid: CidLink): MSTNode {
		const rawCid = assertDagCborCid(cid);

		const staged = this.#staged.get(rawCid);
		if (staged !== undefined) {
			return staged;
		}

		const cached = this.#cache.get(rawCid);
		if (cached !== undefined) {
			return cached;
		}

		const bytes = this.#source.get(cid);
		if (bytes === null) {
			throw new MissingBlockError(cid.$link, 'mst-node');
		}

		const node = decodeNodeBlock(cid, bytes, this.#verifyBlocks);
		this.#cache.put(rawCid, node);
		return node;
	}

	#findPath(key: string, collectBlocks: BlockMap | null): CidLink | null {
		assertMstKey(key);

		const root = this.#load(this.#root);
		if (root.isEmpty) {
			if (collectBlocks !== null) {
				collectBlocks.set(root.cid, root.bytes);
			}
			return null;
		}

		let node = root;
		let curHeight = root.requireHeight();
		let lpath = NodeWalker.PATH_MIN;
		let rpath = NodeWalker.PATH_MAX;
		let depth = 0;

		const keyHeight = getKeyHeight(key);

		while (true) {
			if (collectBlocks !== null) {
				collectBlocks.set(node.cid, node.bytes);
			}

			if (keyHeight > curHeight) {
				return null;
			}

			const idx = node.lowerBound(key);
			if (idx < node.keys.length && node.keys[idx] === key) {
				return node.values[idx]!;
			}

			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return null;
			}

			depth += 1;
			if (depth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
			}

			const childLpath = idx === 0 ? lpath : node.keys[idx - 1]!;
			const childRpath = idx === node.keys.length ? rpath : node.keys[idx]!;

			const child = this.#load(subtree);
			if (!this.#trusted) {
				validateChildNode(child, curHeight, childLpath, childRpath);
			}

			node = child;
			curHeight -= 1;
			lpath = childLpath;
			rpath = childRpath;
		}
	}

	#collectCovering(
		node: MSTNode,
		key: string,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		blocks: BlockMap,
	): void {
		blocks.set(node.cid, node.bytes);

		const idx = node.lowerBound(key);
		const keys = node.keys;
		const subtrees = node.subtrees;

		if (idx < keys.length && keys[idx] === key) {
			const left = subtrees[idx]!;
			if (left !== null) {
				const leftLpath = idx === 0 ? lpath : keys[idx - 1]!;
				this.#descendCovering(left, key, curHeight, leftLpath, key, depth, blocks);
			}

			const right = subtrees[idx + 1]!;
			if (right !== null) {
				const rightRpath = idx + 1 === keys.length ? rpath : keys[idx + 1]!;
				this.#descendCovering(right, key, curHeight, key, rightRpath, depth, blocks);
			}
			return;
		}

		const subtree = subtrees[idx]!;
		if (subtree !== null) {
			const childLpath = idx === 0 ? lpath : keys[idx - 1]!;
			const childRpath = idx === keys.length ? rpath : keys[idx]!;
			this.#descendCovering(subtree, key, curHeight, childLpath, childRpath, depth, blocks);
		}
	}

	#descendCovering(
		childCid: CidLink,
		key: string,
		parentHeight: number,
		childLpath: string,
		childRpath: string,
		depth: number,
		blocks: BlockMap,
	): void {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const child = this.#load(childCid);
		if (!this.#trusted) {
			validateChildNode(child, parentHeight, childLpath, childRpath);
		}

		this.#collectCovering(child, key, parentHeight - 1, childLpath, childRpath, nextDepth, blocks);
	}

	// #region mutations

	#putHere(node: MSTNode, key: string, val: CidLink, keyHeight: number, depth: number): MSTNode {
		const idx = node.lowerBound(key);

		if (idx < node.keys.length && node.keys[idx] === key) {
			if (isSameCidLink(node.values[idx]!, val)) {
				return node;
			}

			return this.#stage(
				MSTNode._trusted(node.keys, replaceAt(node.values, idx, val), node.subtrees, keyHeight),
			);
		}

		if (node.keys.length > 0 && node.height !== keyHeight) {
			throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
		}

		const [lsub, rsub] = this.#splitOnKey(node.subtrees[idx]!, key, depth);

		return this.#stage(
			MSTNode._trusted(
				insertAt(node.keys, idx, key),
				insertAt(node.values, idx, val),
				[...node.subtrees.slice(0, idx), lsub, rsub, ...node.subtrees.slice(idx + 1)],
				keyHeight,
			),
		);
	}

	#putRecursive(
		node: MSTNode,
		key: string,
		val: CidLink,
		keyHeight: number,
		treeHeight: number,
		depth: number,
	): MSTNode {
		if (keyHeight > treeHeight) {
			if (keyHeight - treeHeight > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; height=${keyHeight}`);
			}

			const parent = this.#stage(MSTNode._trusted([], [], [node.cid], null));
			return this.#putRecursive(parent, key, val, keyHeight, treeHeight + 1, depth);
		}

		if (keyHeight < treeHeight) {
			const nextDepth = depth + 1;
			if (nextDepth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
			}

			const idx = node.lowerBound(key);
			const oldSubCid = node.subtrees[idx]!;
			const subNode = oldSubCid !== null ? this.#load(oldSubCid) : MSTNode.empty();

			const updatedSub = this.#putRecursive(subNode, key, val, keyHeight, treeHeight - 1, nextDepth);
			const updatedSubCid = updatedSub.cid;

			if (oldSubCid !== null && isSameCidLink(oldSubCid, updatedSubCid)) {
				return node;
			}

			return this.#stage(
				MSTNode._trusted(node.keys, node.values, replaceAt(node.subtrees, idx, updatedSubCid), node.height),
			);
		}

		return this.#putHere(node, key, val, keyHeight, depth);
	}

	#splitOnKey(nodeCid: CidLink | null, key: string, depth: number): [CidLink | null, CidLink | null] {
		if (nodeCid === null) {
			return [null, null];
		}

		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const node = this.#load(nodeCid);
		const height = node.height;
		const idx = node.lowerBound(key);
		const [lsub, rsub] = this.#splitOnKey(node.subtrees[idx]!, key, nextDepth);

		const leftNode = MSTNode._trusted(
			node.keys.slice(0, idx),
			node.values.slice(0, idx),
			[...node.subtrees.slice(0, idx), lsub],
			height,
		);
		const leftCid = leftNode.isEmpty ? null : this.#stage(leftNode).cid;

		const rightNode = MSTNode._trusted(
			node.keys.slice(idx),
			node.values.slice(idx),
			[rsub, ...node.subtrees.slice(idx + 1)],
			height,
		);
		const rightCid = rightNode.isEmpty ? null : this.#stage(rightNode).cid;

		return [leftCid, rightCid];
	}

	#squashTop(node: MSTNode, depth: number): MSTNode {
		if (node.keys.length > 0) {
			return node;
		}

		const subtree = node.subtrees[0]!;
		if (subtree === null) {
			return node;
		}

		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		return this.#squashTop(this.#load(subtree), nextDepth);
	}

	#deleteRecursive(
		node: MSTNode,
		key: string,
		keyHeight: number,
		treeHeight: number,
		depth: number,
	): MSTNode | null {
		if (keyHeight > treeHeight) {
			return node.isEmpty ? null : node;
		}

		const idx = node.lowerBound(key);

		if (keyHeight < treeHeight) {
			const oldSubCid = node.subtrees[idx]!;
			if (oldSubCid === null) {
				return node.isEmpty ? null : node;
			}

			const nextDepth = depth + 1;
			if (nextDepth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
			}

			const updatedSub = this.#deleteRecursive(
				this.#load(oldSubCid),
				key,
				keyHeight,
				treeHeight - 1,
				nextDepth,
			);
			const updatedSubCid = updatedSub === null ? null : updatedSub.cid;

			if (updatedSubCid !== null && isSameCidLink(oldSubCid, updatedSubCid)) {
				return node;
			}

			const updated = MSTNode._trusted(
				node.keys,
				node.values,
				replaceAt(node.subtrees, idx, updatedSubCid),
				node.height,
			);

			return updated.isEmpty ? null : this.#stage(updated);
		}

		if (idx === node.keys.length || node.keys[idx] !== key) {
			return node.isEmpty ? null : node;
		}

		const merged = this.#merge(node.subtrees[idx]!, node.subtrees[idx + 1]!, depth);
		const updated = MSTNode._trusted(
			removeAt(node.keys, idx),
			removeAt(node.values, idx),
			[...node.subtrees.slice(0, idx), merged, ...node.subtrees.slice(idx + 2)],
			keyHeight,
		);

		return updated.isEmpty ? null : this.#stage(updated);
	}

	#merge(leftCid: CidLink | null, rightCid: CidLink | null, depth: number): CidLink | null {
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

		const left = this.#load(leftCid);
		const right = this.#load(rightCid);

		const leftHeight = left.height;
		const rightHeight = right.height;

		if (left.keys.length > 0 && right.keys.length > 0 && leftHeight !== rightHeight) {
			throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
		}

		const mergedBoundary = this.#merge(
			left.subtrees[left.subtrees.length - 1]!,
			right.subtrees[0]!,
			nextDepth,
		);

		const merged = MSTNode._trusted(
			[...left.keys, ...right.keys],
			[...left.values, ...right.values],
			[...left.subtrees.slice(0, -1), mergedBoundary, ...right.subtrees.slice(1)],
			left.keys.length > 0 ? leftHeight : rightHeight,
		);

		return merged.isEmpty ? null : this.#stage(merged).cid;
	}

	// #endregion

	// #region traversals & diff

	*#walkRangeForward(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		range: NormalizedRange,
		visited: CidMap<boolean>,
		state: { yielded: number },
	): IterableIterator<[key: string, value: CidLink]> {
		const keys = node.keys;
		const values = node.values;
		const subtrees = node.subtrees;
		const len = keys.length;
		const { lower, upper, limit } = range;

		for (let i = 0; i < len; i++) {
			const key = keys[i]!;
			const sub = subtrees[i]!;

			if (sub !== null && (lower === null || key > lower.value)) {
				const childLpath = i === 0 ? lpath : keys[i - 1]!;
				const child = this.#loadChildVisited(sub, curHeight, childLpath, key, depth, visited, this.#trusted);
				yield* this.#walkRangeForward(
					child,
					curHeight - 1,
					childLpath,
					key,
					depth + 1,
					range,
					visited,
					state,
				);
				if (state.yielded >= limit) {
					return;
				}
			}

			if (!matchesUpper(key, upper)) {
				return;
			}

			if (matchesLower(key, lower)) {
				yield [key, values[i]!];
				state.yielded += 1;
				if (state.yielded >= limit) {
					return;
				}
			}

			if (upper !== null && key === upper.value) {
				return;
			}
		}

		const lastSub = subtrees[len]!;
		if (lastSub !== null && (len === 0 || upper === null || keys[len - 1]! < upper.value)) {
			const childLpath = len === 0 ? lpath : keys[len - 1]!;
			const child = this.#loadChildVisited(
				lastSub,
				curHeight,
				childLpath,
				rpath,
				depth,
				visited,
				this.#trusted,
			);
			yield* this.#walkRangeForward(
				child,
				curHeight - 1,
				childLpath,
				rpath,
				depth + 1,
				range,
				visited,
				state,
			);
		}
	}

	*#walkRangeReverse(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		range: NormalizedRange,
		visited: CidMap<boolean>,
		state: { yielded: number },
	): IterableIterator<[key: string, value: CidLink]> {
		const keys = node.keys;
		const values = node.values;
		const subtrees = node.subtrees;
		const len = keys.length;
		const { lower, upper, limit } = range;

		for (let i = len - 1; i >= 0; i--) {
			const key = keys[i]!;
			const sub = subtrees[i + 1]!;

			if (sub !== null && (upper === null || key < upper.value)) {
				const childRpath = i + 1 === len ? rpath : keys[i + 1]!;
				const child = this.#loadChildVisited(sub, curHeight, key, childRpath, depth, visited, this.#trusted);
				yield* this.#walkRangeReverse(
					child,
					curHeight - 1,
					key,
					childRpath,
					depth + 1,
					range,
					visited,
					state,
				);
				if (state.yielded >= limit) {
					return;
				}
			}

			if (!matchesLower(key, lower)) {
				return;
			}

			if (matchesUpper(key, upper)) {
				yield [key, values[i]!];
				state.yielded += 1;
				if (state.yielded >= limit) {
					return;
				}
			}

			if (lower !== null && key === lower.value) {
				return;
			}
		}

		const firstSub = subtrees[0]!;
		if (firstSub !== null && (len === 0 || lower === null || keys[0]! > lower.value)) {
			const childRpath = len === 0 ? rpath : keys[0]!;
			const child = this.#loadChildVisited(
				firstSub,
				curHeight,
				lpath,
				childRpath,
				depth,
				visited,
				this.#trusted,
			);
			yield* this.#walkRangeReverse(
				child,
				curHeight - 1,
				lpath,
				childRpath,
				depth + 1,
				range,
				visited,
				state,
			);
		}
	}

	*#walkNodes(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidMap<boolean>,
	): IterableIterator<MSTNode> {
		const keys = node.keys;
		const subtrees = node.subtrees;
		const len = keys.length;

		for (let i = 0; i <= len; i++) {
			const sub = subtrees[i]!;
			if (sub === null) {
				continue;
			}

			const childLpath = i === 0 ? lpath : keys[i - 1]!;
			const childRpath = i === len ? rpath : keys[i]!;
			const child = this.#loadChildVisited(
				sub,
				curHeight,
				childLpath,
				childRpath,
				depth,
				visited,
				this.#trusted,
			);
			yield child;
			yield* this.#walkNodes(child, curHeight - 1, childLpath, childRpath, depth + 1, visited);
		}
	}

	#verifySubtree(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidMap<boolean>,
	): void {
		const keys = node.keys;
		const subtrees = node.subtrees;
		const len = keys.length;

		for (let i = 0; i <= len; i++) {
			const sub = subtrees[i]!;
			if (sub === null) {
				continue;
			}

			const childLpath = i === 0 ? lpath : keys[i - 1]!;
			const childRpath = i === len ? rpath : keys[i]!;
			const child = this.#loadChildVisited(sub, curHeight, childLpath, childRpath, depth, visited, false);
			this.#verifySubtree(child, curHeight - 1, childLpath, childRpath, depth + 1, visited);
		}
	}

	#collectSubtree(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		out: CidMap<MSTNode>,
		visited: CidMap<boolean>,
	): void {
		out.set(CID.toLinkBytes(node.cid), node);

		const keys = node.keys;
		const subtrees = node.subtrees;
		const len = keys.length;

		for (let i = 0; i <= len; i++) {
			const sub = subtrees[i]!;
			if (sub === null) {
				continue;
			}

			const childLpath = i === 0 ? lpath : keys[i - 1]!;
			const childRpath = i === len ? rpath : keys[i]!;
			const child = this.#loadChildVisited(
				sub,
				curHeight,
				childLpath,
				childRpath,
				depth,
				visited,
				this.#trusted,
			);
			this.#collectSubtree(child, curHeight - 1, childLpath, childRpath, depth + 1, out, visited);
		}
	}

	#loadChildVisited(
		cid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidMap<boolean>,
		trusted: boolean,
	): MSTNode {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const cidBytes = assertDagCborCid(cid);
		if (visited.has(cidBytes)) {
			throw new VisitedCidError(cid.$link);
		}
		visited.set(cidBytes, true);

		const child = this.#load(cid);
		if (!trusted) {
			validateChildNode(child, parentHeight, lpath, rpath);
		}

		return child;
	}

	static #diffWalkers(
		treeA: Mst,
		treeB: Mst,
		a: NodeWalker,
		b: NodeWalker,
		created: CidMap<MSTNode>,
		deleted: CidMap<MSTNode>,
		visitedA: CidMap<boolean>,
		visitedB: CidMap<boolean>,
	): void {
		const aNode = a.frame.node;
		const bNode = b.frame.node;

		if (isSameCidLink(aNode.cid, bNode.cid)) {
			return;
		}

		created.set(CID.toLinkBytes(bNode.cid), bNode);
		deleted.set(CID.toLinkBytes(aNode.cid), aNode);

		while (true) {
			while (a.rpath !== b.rpath) {
				while (a.rpath < b.rpath && !a.done) {
					const aSub = a.subtree;
					if (aSub !== null) {
						const cidBytes = assertDagCborCid(aSub);
						if (visitedA.has(cidBytes)) {
							throw new VisitedCidError(aSub.$link);
						}
						visitedA.set(cidBytes, true);

						const child = treeA.#load(aSub);
						a.down(child, treeA.#trusted);
						deleted.set(cidBytes, child);
					} else {
						a.rightOrUp();
					}
				}

				while (b.rpath < a.rpath && !b.done) {
					const bSub = b.subtree;
					if (bSub !== null) {
						const cidBytes = assertDagCborCid(bSub);
						if (visitedB.has(cidBytes)) {
							throw new VisitedCidError(bSub.$link);
						}
						visitedB.set(cidBytes, true);

						const child = treeB.#load(bSub);
						b.down(child, treeB.#trusted);
						created.set(cidBytes, child);
					} else {
						b.rightOrUp();
					}
				}
			}

			// rpaths now match; compare subtrees directly before loading
			const aSub = a.subtree;
			const bSub = b.subtree;

			if (aSub !== null && bSub !== null) {
				const aBytes = assertDagCborCid(aSub);
				const bBytes = assertDagCborCid(bSub);

				if (visitedA.has(aBytes)) {
					throw new VisitedCidError(aSub.$link);
				}
				visitedA.set(aBytes, true);

				if (visitedB.has(bBytes)) {
					throw new VisitedCidError(bSub.$link);
				}
				visitedB.set(bBytes, true);

				if (!isSameCidLink(aSub, bSub)) {
					const aChild = treeA.#load(aSub);
					const bChild = treeB.#load(bSub);

					const aSubWalker = a.createSubtreeWalker(aChild, treeA.#trusted);
					const bSubWalker = b.createSubtreeWalker(bChild, treeB.#trusted);
					Mst.#diffWalkers(treeA, treeB, aSubWalker, bSubWalker, created, deleted, visitedA, visitedB);
				}
			} else if (aSub !== null) {
				const aChild = treeA.#loadChildVisited(
					aSub,
					a.height,
					a.lpath,
					a.rpath,
					a.depth,
					visitedA,
					treeA.#trusted,
				);
				treeA.#collectSubtree(aChild, a.height - 1, a.lpath, a.rpath, a.depth + 1, deleted, visitedA);
			} else if (bSub !== null) {
				const bChild = treeB.#loadChildVisited(
					bSub,
					b.height,
					b.lpath,
					b.rpath,
					b.depth,
					visitedB,
					treeB.#trusted,
				);
				treeB.#collectSubtree(bChild, b.height - 1, b.lpath, b.rpath, b.depth + 1, created, visitedB);
			}

			if (a.atEnd && b.atEnd) {
				break;
			}

			a.rightOrUp();
			b.rightOrUp();
		}
	}

	// #endregion

	// #endregion
}
