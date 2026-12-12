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
	EMPTY_SYNC_SOURCE,
	type NodeFrame,
	type RangeFrame,
	computeRecordDeltas,
	decodeNodeBlock,
	getEmptyBlockMap,
	hasChildSubtree,
	initialForwardIdx,
	initialReverseIdx,
	isSameCidLink,
	prepareBatchOps,
	validateNodeHeights,
} from './internal.ts';
import { MAX_MST_DEPTH, PATH_MAX, PATH_MIN, assertMstKey, getKeyHeight } from './key.ts';
import { type MutationLoader, OverlaySyncSource, applyPreparedOpsSync } from './mutate.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import type {
	MstApplyResult,
	MstDiffResult,
	MstOptions,
	MstProofResult,
	MstRangeOptions,
	MstWriteOp,
} from './types.ts';
import { NodeWalker, matchesLower, matchesUpper, normalizeRange, validateChildNode } from './walker.ts';

/** synchronous read-only MST handle backed by a {@link SyncBlockSource} */
export class Mst {
	readonly #source: SyncBlockSource;
	readonly #root: CidLink;
	readonly #verifyBlocks: boolean;
	readonly #trusted: boolean;
	readonly #cache: CidLruCache<MSTNode>;
	readonly #mutationLoader: MutationLoader;

	private constructor(
		source: SyncBlockSource,
		root: CidLink,
		verifyBlocks: boolean,
		trusted: boolean,
		cache: CidLruCache<MSTNode>,
	) {
		this.#source = source;
		this.#root = root;
		this.#verifyBlocks = verifyBlocks;
		this.#trusted = trusted;
		this.#cache = cache;
		this.#mutationLoader = {
			load: (cid) => this.#load(cid),
		};
	}

	/**
	 * opens an MST rooted at `root`
	 *
	 * @param source block source
	 * @param root MST root CID
	 * @param options MST options
	 * @returns MST handle
	 * @throws {RepoError} if `root` is not a valid DAG-CBOR CIDv1
	 */
	static open(source: SyncBlockSource, root: CidLink, options?: MstOptions): Mst {
		assertDagCborCid(root);

		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;

		return new Mst(source, root, verifyBlocks, trusted, new CidLruCache(cacheSize));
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

		const cache = new CidLruCache<MSTNode>(cacheSize);
		cache.put(CID.toLinkBytes(EMPTY_NODE_CID), MSTNode.empty());

		return new Mst(
			OverlaySyncSource.extend(source, getEmptyBlockMap()),
			EMPTY_NODE_CID,
			verifyBlocks,
			trusted,
			cache,
		);
	}

	/** MST root CID */
	get root(): CidLink {
		return this.#root;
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
	 * applies write operations (last write wins per key) without mutating this handle or its backing store
	 *
	 * @param ops write operations
	 * @returns new root CID, overlaid handle, created node blocks, and replaced node CIDs
	 * @throws {InvalidMstKeyError} if any key is invalid
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if an accessed or resulting node is invalid
	 */
	apply(ops: Iterable<MstWriteOp>): MstApplyResult<Mst> {
		const list = Array.isArray(ops) ? (ops as readonly MstWriteOp[]) : Array.from(ops);
		const len = list.length;
		if (len === 0) {
			return {
				root: this.#root,
				tree: this,
				newBlocks: new BlockMap(),
				removedNodes: [],
			};
		}

		const { sorted, maxSetHeight } = prepareBatchOps(list);

		const outcome = applyPreparedOpsSync(this.#mutationLoader, this.#root, sorted, maxSetHeight);
		if (!outcome.changed) {
			return {
				root: this.#root,
				tree: this,
				newBlocks: outcome.newBlocks,
				removedNodes: outcome.removedNodes,
			};
		}

		for (const [raw, node] of outcome.newNodes.rawEntries()) {
			this.#cache.put(raw, node);
		}

		const nextSource =
			outcome.newBlocks.size > 0
				? OverlaySyncSource.extend(this.#source, outcome.newBlocks, outcome.removedNodes)
				: this.#source;

		return {
			root: outcome.root,
			tree: new Mst(nextSource, outcome.root, this.#verifyBlocks, this.#trusted, this.#cache),
			newBlocks: outcome.newBlocks,
			removedNodes: outcome.removedNodes,
		};
	}

	/**
	 * iterates over `[key, value]` entries in key order
	 *
	 * @param options range, direction, and limit options
	 * @returns iterator of `[key, value]` pairs
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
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
				lpath: PATH_MIN,
				rpath: PATH_MAX,
				depth: 0,
				idx: initialReverseIdx(root, PATH_MAX, upper),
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
			lpath: PATH_MIN,
			rpath: PATH_MAX,
			depth: 0,
			idx: initialForwardIdx(root, PATH_MIN, lower),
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
	 * iterates over distinct collections in ascending order (O(log N) per collection)
	 *
	 * @returns iterator of collection names
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
	 */
	*collections(): IterableIterator<string> {
		let gte: string | undefined;

		while (true) {
			const next = this.entries({ gte, limit: 1 }).next();
			if (next.done) {
				return;
			}

			const key = next.value[0];
			const collection = key.slice(0, key.indexOf('/'));
			yield collection;

			// `'0'` (0x30) immediately follows `'/'` (0x2f) in ASCII, so seeking `collection + '0'` jumps past all
			// remaining keys in `collection/` in O(log N)
			gte = `${collection}0`;
		}
	}

	/**
	 * iterates over all MST nodes in pre-order
	 *
	 * @returns iterator of {@link MSTNode}
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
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
			lpath: PATH_MIN,
			rpath: PATH_MAX,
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
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a descended node is invalid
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
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a descended node is invalid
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
		let lpath = PATH_MIN;
		let rpath = PATH_MAX;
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
	 * computes the difference from this tree to `other`
	 *
	 * @param other target MST handle
	 * @returns new node blocks, removed node CIDs, and record deltas
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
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
			other.#collectSubtree(rootB, rootB.requireHeight(), PATH_MIN, PATH_MAX, 0, created, visitedB);
		} else if (rootB.isEmpty) {
			created.set(CID.toLinkBytes(rootB.cid), rootB);
			this.#collectSubtree(rootA, rootA.requireHeight(), PATH_MIN, PATH_MAX, 0, deleted, visitedA);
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
	 * verifies all MST structural invariants across the entire tree, ignoring `trusted`
	 *
	 * @throws {MissingBlockError} if a referenced node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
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

		this.#verifySubtree(root, root.requireHeight(), PATH_MIN, PATH_MAX, 0, visited);
	}

	// #region internal helpers

	#load(cid: CidLink): MSTNode {
		const rawCid = assertDagCborCid(cid);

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
		let lpath = PATH_MIN;
		let rpath = PATH_MAX;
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
