import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { equals } from '@atcute/uint8array';

import { InvalidMstNodeError, MissingBlockError, VisitedCidError } from '../errors.ts';
import { BlockMap, type SyncBlockSource, assertDagCborCid } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';
import { CidSet } from '../utils/cid-set.ts';
import { CidLruCache } from '../utils/lru.ts';

import {
	DEFAULT_CACHE_SIZE,
	EMPTY_CIDS,
	EMPTY_STRINGS,
	EMPTY_SUBTREES,
	EMPTY_SYNC_SOURCE,
	type NodeFrame,
	type PreparedMstOp,
	type RangeFrame,
	advanceToOpAtHeight,
	computeRecordDeltas,
	decodeNodeBlock,
	hasChildSubtree,
	hasOpAtOrBelow,
	initialForwardIdx,
	initialReverseIdx,
	insertAt,
	isSameCidLink,
	isSameNullableCidLink,
	prepareBatchOps,
	removeAt,
	replaceAt,
	validateNodeHeights,
} from './internal.ts';
import { MAX_MST_DEPTH, assertMstKey, getKeyHeight } from './key.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import type { MstDiffResult, MstOptions, MstProofResult, MstWriteOp } from './types.ts';
import {
	type MstRangeOptions,
	NodeWalker,
	matchesLower,
	matchesUpper,
	normalizeRange,
	validateChildNode,
} from './walker.ts';

/** synchronous immutable handle to an MST backed by a {@link SyncBlockSource} */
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
	 * opens an MST rooted at `root`
	 *
	 * @param source block source
	 * @param root root MST node CID
	 * @param options MST options
	 * @returns MST handle
	 */
	static open(source: SyncBlockSource, root: CidLink, options?: MstOptions): Mst {
		assertDagCborCid(root);

		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;

		return new Mst(source, root, verifyBlocks, trusted, new CidLruCache(cacheSize), new CidMap());
	}

	/**
	 * creates an empty MST handle
	 *
	 * @param source backing block source
	 * @param options MST options
	 * @returns empty MST handle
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

	/** root MST node CID */
	get root(): CidLink {
		return this.#root;
	}

	/**
	 * returns a handle for the same root with staged nodes cleared, retaining the read cache
	 *
	 * @returns MST handle with no staged nodes
	 */
	clearStaged(): Mst {
		return new Mst(this.#source, this.#root, this.#verifyBlocks, this.#trusted, this.#cache, new CidMap());
	}

	/**
	 * looks up the value CID for a key
	 *
	 * @param key MST key (`collection/rkey`)
	 * @returns value CID, or null if absent
	 * @throws {InvalidMstKeyError} if `key` is invalid
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a descended node is invalid
	 */
	get(key: string): CidLink | null {
		return this.#findPath(key, null);
	}

	/**
	 * sets a key to a value CID
	 *
	 * @param key MST key (`collection/rkey`)
	 * @param value record value CID
	 * @returns updated handle, or `this` if unchanged
	 * @throws {InvalidMstKeyError} if `key` is invalid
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
	 * deletes a key from the tree
	 *
	 * @param key MST key (`collection/rkey`)
	 * @returns updated handle, or `this` if absent
	 * @throws {InvalidMstKeyError} if `key` is invalid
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
	 * applies a sequence of write operations in order
	 *
	 * @param ops write operations
	 * @returns updated handle
	 */
	apply(ops: Iterable<MstWriteOp>): Mst {
		const list = Array.isArray(ops) ? (ops as readonly MstWriteOp[]) : Array.from(ops);
		const len = list.length;
		if (len === 0) {
			return this;
		}

		if (len === 1) {
			const op = list[0]!;
			return op.type === 'set' ? this.set(op.key, op.value) : this.delete(op.key);
		}

		const { sorted, maxSetHeight } = prepareBatchOps(list);
		const root = this.#load(this.#root);

		if (root.isEmpty) {
			if (maxSetHeight < 0) {
				return this;
			}

			// at least one `set` lands at `maxSetHeight`, so the resulting root is non-empty and already squashed
			const builtCid = this.#applyAt(null, maxSetHeight, sorted, 0, sorted.length, 0)!;
			return this.#withRoot(builtCid);
		}

		let curNode: MSTNode = root;
		let curHeight = root.requireHeight();

		if (maxSetHeight > curHeight) {
			if (maxSetHeight - curHeight > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; height=${maxSetHeight}`);
			}

			while (curHeight < maxSetHeight) {
				const childCid = curNode === root ? root.cid : this.#stage(curNode).cid;
				curNode = MSTNode._trusted([], [], [childCid], null);
				curHeight++;
			}
		}

		const updatedCid = this.#applyAt(curNode, curHeight, sorted, 0, sorted.length, 0);
		const finalNode =
			updatedCid === null ? this.#stage(MSTNode.empty()) : this.#squashTop(this.#load(updatedCid), 0);

		const newCid = finalNode.cid;
		if (isSameCidLink(newCid, this.#root)) {
			return this;
		}

		return this.#withRoot(newCid);
	}

	/**
	 * iterates over `[key, value]` entries
	 *
	 * @param options range, direction, and limit options
	 * @returns iterator of `[key, value]` pairs
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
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
		const visited = new CidSet();
		visited.add(CID.toLinkBytes(this.#root));

		const { lower, upper, limit } = range;
		const unbounded = lower === null && upper === null && limit === Number.POSITIVE_INFINITY;
		let yielded = 0;

		if (range.reverse) {
			let top: RangeFrame | null = {
				node: root,
				lpath: NodeWalker.PATH_MIN,
				rpath: NodeWalker.PATH_MAX,
				depth: 0,
				idx: initialReverseIdx(root, NodeWalker.PATH_MAX, upper),
				descended: false,
				parent: null,
			};

			while (top !== null) {
				const frame: RangeFrame = top;
				const node = frame.node;
				const keys = node.keys;
				const len = keys.length;
				const i = frame.idx;
				const curHeight = rootHeight - frame.depth;

				if (i >= 0) {
					const key = keys[i]!;

					if (!frame.descended) {
						frame.descended = true;
						const sub = node.subtrees[i + 1]!;
						if (sub !== null && (upper === null || key < upper.value)) {
							const childRpath = i + 1 === len ? frame.rpath : keys[i + 1]!;
							const child = unbounded
								? this.#loadChildVisitedUncached(sub, curHeight, key, childRpath, frame.depth, visited)
								: this.#loadChildVisited(sub, curHeight, key, childRpath, frame.depth, visited);
							top = {
								node: child,
								lpath: key,
								rpath: childRpath,
								depth: frame.depth + 1,
								idx: initialReverseIdx(child, childRpath, upper),
								descended: false,
								parent: frame,
							};
							continue;
						}
					}

					if (!matchesLower(key, lower)) {
						return;
					}

					if (matchesUpper(key, upper)) {
						yield [key, node.values[i]!];
						if (++yielded >= limit) {
							return;
						}
					}

					if (lower !== null && key === lower.value) {
						return;
					}

					frame.idx = i - 1;
					frame.descended = false;
					continue;
				}

				top = frame.parent;
				const firstSub = node.subtrees[0]!;
				if (firstSub !== null && (len === 0 || lower === null || keys[0]! > lower.value)) {
					const childRpath = len === 0 ? frame.rpath : keys[0]!;
					const child = unbounded
						? this.#loadChildVisitedUncached(
								firstSub,
								curHeight,
								frame.lpath,
								childRpath,
								frame.depth,
								visited,
							)
						: this.#loadChildVisited(firstSub, curHeight, frame.lpath, childRpath, frame.depth, visited);
					top = {
						node: child,
						lpath: frame.lpath,
						rpath: childRpath,
						depth: frame.depth + 1,
						idx: initialReverseIdx(child, childRpath, upper),
						descended: false,
						parent: top,
					};
				}
			}

			return;
		}

		let top: RangeFrame | null = {
			node: root,
			lpath: NodeWalker.PATH_MIN,
			rpath: NodeWalker.PATH_MAX,
			depth: 0,
			idx: initialForwardIdx(root, NodeWalker.PATH_MIN, lower),
			descended: false,
			parent: null,
		};

		while (top !== null) {
			const frame: RangeFrame = top;
			const node = frame.node;
			const keys = node.keys;
			const len = keys.length;
			const i = frame.idx;
			const curHeight = rootHeight - frame.depth;

			if (i < len) {
				const key = keys[i]!;

				if (!frame.descended) {
					frame.descended = true;
					const sub = node.subtrees[i]!;
					if (sub !== null && (lower === null || key > lower.value)) {
						const childLpath = i === 0 ? frame.lpath : keys[i - 1]!;
						const child = unbounded
							? this.#loadChildVisitedUncached(sub, curHeight, childLpath, key, frame.depth, visited)
							: this.#loadChildVisited(sub, curHeight, childLpath, key, frame.depth, visited);
						top = {
							node: child,
							lpath: childLpath,
							rpath: key,
							depth: frame.depth + 1,
							idx: initialForwardIdx(child, childLpath, lower),
							descended: false,
							parent: frame,
						};
						continue;
					}
				}

				if (!matchesUpper(key, upper)) {
					return;
				}

				if (matchesLower(key, lower)) {
					yield [key, node.values[i]!];
					if (++yielded >= limit) {
						return;
					}
				}

				if (upper !== null && key === upper.value) {
					return;
				}

				frame.idx = i + 1;
				frame.descended = false;
				continue;
			}

			top = frame.parent;
			const lastSub = node.subtrees[len]!;
			if (lastSub !== null && (len === 0 || upper === null || keys[len - 1]! < upper.value)) {
				const childLpath = len === 0 ? frame.lpath : keys[len - 1]!;
				const child = unbounded
					? this.#loadChildVisitedUncached(lastSub, curHeight, childLpath, frame.rpath, frame.depth, visited)
					: this.#loadChildVisited(lastSub, curHeight, childLpath, frame.rpath, frame.depth, visited);
				top = {
					node: child,
					lpath: childLpath,
					rpath: frame.rpath,
					depth: frame.depth + 1,
					idx: initialForwardIdx(child, childLpath, lower),
					descended: false,
					parent: top,
				};
			}
		}
	}

	/**
	 * iterates over all MST nodes in pre-order
	 *
	 * @returns iterator of {@link MSTNode}
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
	 */
	*nodes(): IterableIterator<MSTNode> {
		const root = this.#load(this.#root);
		const visited = new CidSet();
		visited.add(CID.toLinkBytes(this.#root));

		yield root;
		if (root.isEmpty) {
			return;
		}

		const rootHeight = root.requireHeight();
		let top: NodeFrame | null = {
			node: root,
			lpath: NodeWalker.PATH_MIN,
			rpath: NodeWalker.PATH_MAX,
			depth: 0,
			idx: 0,
			parent: null,
		};

		while (top !== null) {
			const frame: NodeFrame = top;
			const node = frame.node;
			const keys = node.keys;
			const subtrees = node.subtrees;
			const len = keys.length;

			let i = frame.idx;
			while (i <= len && subtrees[i] === null) {
				i++;
			}

			if (i > len) {
				top = frame.parent;
				continue;
			}

			const parentFrame = i === len ? frame.parent : frame;
			if (i < len) {
				frame.idx = i + 1;
			} else {
				top = frame.parent;
			}

			const childLpath = i === 0 ? frame.lpath : keys[i - 1]!;
			const childRpath = i === len ? frame.rpath : keys[i]!;
			const child = this.#loadChildVisitedUncached(
				subtrees[i]!,
				rootHeight - frame.depth,
				childLpath,
				childRpath,
				frame.depth,
				visited,
			);
			yield child;
			if (hasChildSubtree(child)) {
				top = {
					node: child,
					lpath: childLpath,
					rpath: childRpath,
					depth: frame.depth + 1,
					idx: 0,
					parent: parentFrame,
				};
			}
		}
	}

	/**
	 * builds an inclusion or exclusion proof for `key`
	 *
	 * @param key MST key (`collection/rkey`)
	 * @returns value CID (or null if absent) and proof blocks
	 * @throws {InvalidMstKeyError} if `key` is invalid
	 */
	proof(key: string): MstProofResult {
		const blocks = new BlockMap();
		const value = this.#findPath(key, blocks);
		return { value, blocks };
	}

	/**
	 * builds a Sync v1.1 covering proof for `key`
	 *
	 * @param key MST key (`collection/rkey`)
	 * @returns covering MST node blocks
	 * @throws {InvalidMstKeyError} if `key` is invalid
	 */
	coveringProof(key: string): BlockMap {
		const blocks = new BlockMap();
		this._collectCovering(key, blocks);
		return blocks;
	}

	/**
	 * collects Sync v1.1 covering proof blocks for `key` directly into `blocks`
	 *
	 * @param key MST key (`collection/rkey`)
	 * @param blocks destination block map
	 * @internal
	 */
	_collectCovering(key: string, blocks: BlockMap): void {
		assertMstKey(key);

		const root = this.#load(this.#root);
		blocks.set(root.cid, root.bytes);

		if (root.isEmpty) {
			return;
		}

		let node = root;
		let curHeight = root.requireHeight();
		let lpath = NodeWalker.PATH_MIN;
		let rpath = NodeWalker.PATH_MAX;
		let depth = 0;

		while (true) {
			const idx = node.lowerBound(key);
			const keys = node.keys;
			const subtrees = node.subtrees;
			const len = keys.length;

			if (idx < len && keys[idx] === key) {
				// merge boundary for inverting an op on `key`: rightmost edge of left subtree, leftmost edge of right
				const left = subtrees[idx]!;
				if (left !== null) {
					this.#collectRightEdge(left, curHeight, idx === 0 ? lpath : keys[idx - 1]!, key, depth, blocks);
				}

				const right = subtrees[idx + 1]!;
				if (right !== null) {
					this.#collectLeftEdge(
						right,
						curHeight,
						key,
						idx + 1 === len ? rpath : keys[idx + 1]!,
						depth,
						blocks,
					);
				}
				return;
			}

			const subtree = subtrees[idx]!;
			if (subtree === null) {
				return;
			}

			const childLpath = idx === 0 ? lpath : keys[idx - 1]!;
			const childRpath = idx === len ? rpath : keys[idx]!;
			const child = this.#loadChild(subtree, curHeight, childLpath, childRpath, depth);

			blocks.set(child.cid, child.bytes);
			node = child;
			curHeight -= 1;
			lpath = childLpath;
			rpath = childRpath;
			depth += 1;
		}
	}

	/**
	 * computes the difference between this tree and `other`
	 *
	 * @param other target MST handle
	 * @returns new node blocks, removed node CIDs, and record deltas
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 */
	diff(other: Mst): MstDiffResult {
		if (isSameCidLink(this.#root, other.#root)) {
			return {
				newBlocks: new BlockMap(),
				removedNodes: [],
				ops: [],
			};
		}

		const { created, deleted, newBlocks, removedNodes } = this.#diffNodes(other);
		return { newBlocks, removedNodes, ops: computeRecordDeltas(created, deleted) };
	}

	/**
	 * computes node-level block changes between this tree and `other` without building record deltas
	 *
	 * @param other target MST handle
	 * @returns new node blocks and removed node CIDs
	 * @internal
	 */
	_diffBlocks(other: Mst): { newBlocks: BlockMap; removedNodes: CidLink[] } {
		if (isSameCidLink(this.#root, other.#root)) {
			return {
				newBlocks: new BlockMap(),
				removedNodes: [],
			};
		}

		const { newBlocks, removedNodes } = this.#diffNodes(other);
		return { newBlocks, removedNodes };
	}

	#diffNodes(other: Mst): {
		created: CidMap<MSTNode>;
		deleted: CidMap<MSTNode>;
		newBlocks: BlockMap;
		removedNodes: CidLink[];
	} {
		const created = new CidMap<MSTNode>();
		const deleted = new CidMap<MSTNode>();
		const visitedA = new CidSet();
		const visitedB = new CidSet();

		const rootA = this.#load(this.#root);
		const rootB = other.#load(other.#root);

		visitedA.add(CID.toLinkBytes(this.#root));
		visitedB.add(CID.toLinkBytes(other.#root));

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

		return { created, deleted, newBlocks, removedNodes };
	}

	/**
	 * verifies the structure of the entire tree, ignoring the `trusted` option
	 *
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
	 * @throws {MissingBlockError} if a referenced node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 */
	verify(): void {
		const root = this.#load(this.#root);
		if (root.isEmpty) {
			return;
		}

		if (this.#trusted) {
			validateNodeHeights(root);
		}

		const visited = new CidSet();
		visited.add(CID.toLinkBytes(this.#root));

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

		const node = decodeNodeBlock(cid, bytes, {
			verifyBlocks: this.#verifyBlocks,
			validateHeights: !this.#trusted,
		});
		this.#cache.put(rawCid, node);
		return node;
	}

	#loadUncached(cid: CidLink): MSTNode {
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

		return decodeNodeBlock(cid, bytes, {
			verifyBlocks: this.#verifyBlocks,
			validateHeights: !this.#trusted,
		});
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

			// absent keys cannot exist below their own layer; exclusion proofs still descend to a null leaf
			if (collectBlocks === null && keyHeight === curHeight) {
				return null;
			}

			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return null;
			}

			const childLpath = idx === 0 ? lpath : node.keys[idx - 1]!;
			const childRpath = idx === node.keys.length ? rpath : node.keys[idx]!;
			node = this.#loadChild(subtree, curHeight, childLpath, childRpath, depth);
			curHeight -= 1;
			lpath = childLpath;
			rpath = childRpath;
			depth += 1;
		}
	}

	#loadChild(cid: CidLink, parentHeight: number, lpath: string, rpath: string, depth: number): MSTNode {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const child = this.#load(cid);
		if (!this.#trusted) {
			validateChildNode(child, parentHeight, lpath, rpath);
		}

		return child;
	}

	#collectRightEdge(
		startCid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		blocks: BlockMap,
	): void {
		let curCid: CidLink | null = startCid;
		let curParentHeight = parentHeight;
		let curLpath = lpath;
		let curDepth = depth;

		while (curCid !== null) {
			const child = this.#loadChild(curCid, curParentHeight, curLpath, rpath, curDepth);
			blocks.set(child.cid, child.bytes);

			const len = child.keys.length;
			curCid = child.subtrees[len]!;
			if (len > 0) {
				curLpath = child.keys[len - 1]!;
			}
			curParentHeight -= 1;
			curDepth += 1;
		}
	}

	#collectLeftEdge(
		startCid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		blocks: BlockMap,
	): void {
		let curCid: CidLink | null = startCid;
		let curParentHeight = parentHeight;
		let curRpath = rpath;
		let curDepth = depth;

		while (curCid !== null) {
			const child = this.#loadChild(curCid, curParentHeight, lpath, curRpath, curDepth);
			blocks.set(child.cid, child.bytes);

			const len = child.keys.length;
			curCid = child.subtrees[0]!;
			if (len > 0) {
				curRpath = child.keys[0]!;
			}
			curParentHeight -= 1;
			curDepth += 1;
		}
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

	#applyAt(
		node: MSTNode | null,
		height: number,
		sorted: readonly PreparedMstOp[],
		lo: number,
		hi: number,
		depth: number,
	): CidLink | null {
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

			const subNode = subCid !== null ? this.#load(subCid) : null;
			return this.#applyAt(subNode, height - 1, sorted, subLo, subHi, depth + 1);
		};

		while (opi < hi) {
			const oldKey = oi < oldLen ? oldKeys[oi]! : null;

			// advance monotonically so total scanning across the loop is O(oldLen + ops)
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

				if (op.type === 'set') {
					if (!isSameCidLink(oldVals[oi]!, op.value)) {
						changed = true;
					}

					newSubs.push(updatedLeft);
					newKeys.push(oldKey);
					newVals.push(op.value);
					curSub = oldSubs[oi + 1]!;
				} else {
					changed = true;
					curSub = this.#merge(updatedLeft, oldSubs[oi + 1]!, depth);
				}
				oi++;
			} else if (hasOpAtLevel) {
				// guaranteed `type === 'set'` because nonexistent deletes at `height` are skipped above
				const op = sorted[nextAtLevel]!;
				if (op.type !== 'set') {
					continue;
				}
				changed = true;

				const [lHalf, rHalf] = this.#splitOnKey(curSub, op.key, depth);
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

		return this.#stage(MSTNode._trusted(newKeys, newVals, newSubs, newKeys.length > 0 ? height : null)).cid;
	}

	// #endregion

	// #region traversals & diff

	#verifySubtree(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidSet,
	): void {
		const keys = node.keys;
		const subtrees = node.subtrees;
		const len = keys.length;

		for (let i = 0; i <= len; i++) {
			const sub = subtrees[i]!;
			if (sub === null) {
				continue;
			}

			const nextDepth = depth + 1;
			if (nextDepth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
			}

			const cidBytes = assertDagCborCid(sub);
			if (!visited.add(cidBytes)) {
				throw new VisitedCidError(sub.$link);
			}

			const childLpath = i === 0 ? lpath : keys[i - 1]!;
			const childRpath = i === len ? rpath : keys[i]!;
			const child = this.#loadUncached(sub);
			validateChildNode(child, curHeight, childLpath, childRpath);
			if (this.#trusted) {
				validateNodeHeights(child);
			}
			this.#verifySubtree(child, curHeight - 1, childLpath, childRpath, nextDepth, visited);
		}
	}

	#collectSubtree(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		out: CidMap<MSTNode>,
		visited: CidSet,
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
			const child = this.#loadChildVisited(sub, curHeight, childLpath, childRpath, depth, visited);
			this.#collectSubtree(child, curHeight - 1, childLpath, childRpath, depth + 1, out, visited);
		}
	}

	#loadChildVisited(
		cid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidSet,
	): MSTNode {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const cidBytes = assertDagCborCid(cid);
		if (!visited.add(cidBytes)) {
			throw new VisitedCidError(cid.$link);
		}

		const child = this.#load(cid);
		if (!this.#trusted) {
			validateChildNode(child, parentHeight, lpath, rpath);
		}

		return child;
	}

	#loadChildVisitedUncached(
		cid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidSet,
	): MSTNode {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const cidBytes = assertDagCborCid(cid);
		if (!visited.add(cidBytes)) {
			throw new VisitedCidError(cid.$link);
		}

		const child = this.#loadUncached(cid);
		if (!this.#trusted) {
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
		visitedA: CidSet,
		visitedB: CidSet,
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
						if (!visitedA.add(cidBytes)) {
							throw new VisitedCidError(aSub.$link);
						}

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
						if (!visitedB.add(cidBytes)) {
							throw new VisitedCidError(bSub.$link);
						}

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

				if (!visitedA.add(aBytes)) {
					throw new VisitedCidError(aSub.$link);
				}

				if (!visitedB.add(bBytes)) {
					throw new VisitedCidError(bSub.$link);
				}

				if (!equals(aBytes, bBytes)) {
					const aChild = treeA.#load(aSub);
					const bChild = treeB.#load(bSub);

					const aSubWalker = a.createSubtreeWalker(aChild, treeA.#trusted);
					const bSubWalker = b.createSubtreeWalker(bChild, treeB.#trusted);
					Mst.#diffWalkers(treeA, treeB, aSubWalker, bSubWalker, created, deleted, visitedA, visitedB);
				}
			} else if (aSub !== null) {
				const aChild = treeA.#loadChildVisited(aSub, a.height, a.lpath, a.rpath, a.depth, visitedA);
				treeA.#collectSubtree(aChild, a.height - 1, a.lpath, a.rpath, a.depth + 1, deleted, visitedA);
			} else if (bSub !== null) {
				const bChild = treeB.#loadChildVisited(bSub, b.height, b.lpath, b.rpath, b.depth, visitedB);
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
