import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { equals } from '@atcute/uint8array';

import { InvalidMstNodeError, MissingBlockError, VisitedCidError } from '../errors.ts';
import { type AsyncBlockSource, BlockMap, assertDagCborCid } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';
import { CidSet } from '../utils/cid-set.ts';
import { CidLruCache } from '../utils/lru.ts';

import {
	DEFAULT_CACHE_SIZE,
	EMPTY_ASYNC_SOURCE,
	EMPTY_CIDS,
	EMPTY_STRINGS,
	EMPTY_SUBTREES,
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

/** asynchronous immutable handle to an MST backed by an {@link AsyncBlockSource} */
export class AsyncMst {
	readonly #source: AsyncBlockSource;
	readonly #root: CidLink;
	readonly #verifyBlocks: boolean;
	readonly #trusted: boolean;
	readonly #cache: CidLruCache<MSTNode>;
	readonly #staged: CidMap<MSTNode>;
	readonly #inflight: CidMap<Promise<MSTNode>>;

	private constructor(
		source: AsyncBlockSource,
		root: CidLink,
		verifyBlocks: boolean,
		trusted: boolean,
		cache: CidLruCache<MSTNode>,
		staged: CidMap<MSTNode>,
		inflight: CidMap<Promise<MSTNode>>,
	) {
		this.#source = source;
		this.#root = root;
		this.#verifyBlocks = verifyBlocks;
		this.#trusted = trusted;
		this.#cache = cache;
		this.#staged = staged;
		this.#inflight = inflight;
	}

	/**
	 * opens an MST rooted at `root`
	 *
	 * @param source async block source
	 * @param root root MST node CID
	 * @param options MST options
	 * @returns async MST handle
	 */
	static open(source: AsyncBlockSource, root: CidLink, options?: MstOptions): AsyncMst {
		assertDagCborCid(root);

		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;

		return new AsyncMst(
			source,
			root,
			verifyBlocks,
			trusted,
			new CidLruCache(cacheSize),
			new CidMap(),
			new CidMap(),
		);
	}

	/**
	 * creates an empty async MST handle
	 *
	 * @param source backing async block source
	 * @param options MST options
	 * @returns empty async MST handle
	 */
	static empty(source: AsyncBlockSource = EMPTY_ASYNC_SOURCE, options?: MstOptions): AsyncMst {
		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;

		const emptyNode = MSTNode.empty();
		const staged = new CidMap<MSTNode>();
		staged.set(CID.toLinkBytes(EMPTY_NODE_CID), emptyNode);

		return new AsyncMst(
			source,
			EMPTY_NODE_CID,
			verifyBlocks,
			trusted,
			new CidLruCache(cacheSize),
			staged,
			new CidMap(),
		);
	}

	/** root MST node CID */
	get root(): CidLink {
		return this.#root;
	}

	/**
	 * returns a handle for the same root with staged nodes cleared, retaining the read cache
	 *
	 * @returns async MST handle with no staged nodes
	 */
	clearStaged(): AsyncMst {
		return new AsyncMst(
			this.#source,
			this.#root,
			this.#verifyBlocks,
			this.#trusted,
			this.#cache,
			new CidMap(),
			this.#inflight,
		);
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
	async get(key: string): Promise<CidLink | null> {
		return await this.#findPath(key, null);
	}

	/**
	 * sets a key to a value CID
	 *
	 * @param key MST key (`collection/rkey`)
	 * @param value record value CID
	 * @returns updated handle, or `this` if unchanged
	 * @throws {InvalidMstKeyError} if `key` is invalid
	 */
	async set(key: string, value: CidLink): Promise<AsyncMst> {
		assertMstKey(key);

		const root = await this.#load(this.#root);
		const keyHeight = getKeyHeight(key);

		const newRoot = root.isEmpty
			? await this.#putHere(root, key, value, keyHeight, 0)
			: await this.#putRecursive(root, key, value, keyHeight, root.requireHeight(), 0);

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
	async delete(key: string): Promise<AsyncMst> {
		assertMstKey(key);

		const root = await this.#load(this.#root);
		if (root.isEmpty) {
			return this;
		}

		const result = await this.#deleteRecursive(root, key, getKeyHeight(key), root.requireHeight(), 0);
		const finalNode = result === null ? this.#stage(MSTNode.empty()) : await this.#squashTop(result, 0);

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
	async apply(ops: Iterable<MstWriteOp>): Promise<AsyncMst> {
		const list = Array.isArray(ops) ? (ops as readonly MstWriteOp[]) : Array.from(ops);
		const len = list.length;
		if (len === 0) {
			return this;
		}

		if (len === 1) {
			const op = list[0]!;
			return op.type === 'set' ? await this.set(op.key, op.value) : await this.delete(op.key);
		}

		const { sorted, maxSetHeight } = prepareBatchOps(list);
		const root = await this.#load(this.#root);

		if (root.isEmpty) {
			if (maxSetHeight < 0) {
				return this;
			}

			// at least one `set` lands at `maxSetHeight`, so the resulting root is non-empty and already squashed
			const builtCid = (await this.#applyAt(null, maxSetHeight, sorted, 0, sorted.length, 0))!;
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

		const updatedCid = await this.#applyAt(curNode, curHeight, sorted, 0, sorted.length, 0);
		const finalNode =
			updatedCid === null
				? this.#stage(MSTNode.empty())
				: await this.#squashTop(await this.#load(updatedCid), 0);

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
	 * @returns async iterator of `[key, value]` pairs
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
	 */
	async *entries(options?: MstRangeOptions): AsyncIterableIterator<[key: string, value: CidLink]> {
		const range = normalizeRange(options);
		if (range === null) {
			return;
		}

		const root = await this.#load(this.#root);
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
								? await this.#loadChildVisitedUncached(sub, curHeight, key, childRpath, frame.depth, visited)
								: await this.#loadChildVisited(sub, curHeight, key, childRpath, frame.depth, visited);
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
						? await this.#loadChildVisitedUncached(
								firstSub,
								curHeight,
								frame.lpath,
								childRpath,
								frame.depth,
								visited,
							)
						: await this.#loadChildVisited(
								firstSub,
								curHeight,
								frame.lpath,
								childRpath,
								frame.depth,
								visited,
							);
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
							? await this.#loadChildVisitedUncached(sub, curHeight, childLpath, key, frame.depth, visited)
							: await this.#loadChildVisited(sub, curHeight, childLpath, key, frame.depth, visited);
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
					? await this.#loadChildVisitedUncached(
							lastSub,
							curHeight,
							childLpath,
							frame.rpath,
							frame.depth,
							visited,
						)
					: await this.#loadChildVisited(lastSub, curHeight, childLpath, frame.rpath, frame.depth, visited);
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
	 * @returns async iterator of {@link MSTNode}
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
	 */
	async *nodes(): AsyncIterableIterator<MSTNode> {
		const root = await this.#load(this.#root);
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
			const child = await this.#loadChildVisitedUncached(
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
	async proof(key: string): Promise<MstProofResult> {
		const blocks = new BlockMap();
		const value = await this.#findPath(key, blocks);
		return { value, blocks };
	}

	/**
	 * builds a Sync v1.1 covering proof for `key`
	 *
	 * @param key MST key (`collection/rkey`)
	 * @returns covering MST node blocks
	 * @throws {InvalidMstKeyError} if `key` is invalid
	 */
	async coveringProof(key: string): Promise<BlockMap> {
		const blocks = new BlockMap();
		await this._collectCovering(key, blocks);
		return blocks;
	}

	/**
	 * collects Sync v1.1 covering proof blocks for `key` directly into `blocks`
	 *
	 * @param key MST key (`collection/rkey`)
	 * @param blocks destination block map
	 * @internal
	 */
	async _collectCovering(key: string, blocks: BlockMap): Promise<void> {
		assertMstKey(key);

		const root = await this.#load(this.#root);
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
				const left = subtrees[idx]!;
				const right = subtrees[idx + 1]!;
				if (left !== null || right !== null) {
					await this.#collectMergeBoundary({
						leftCid: left,
						rightCid: right,
						parentHeight: curHeight,
						leftLpath: idx === 0 ? lpath : keys[idx - 1]!,
						splitKey: key,
						rightRpath: idx + 1 === len ? rpath : keys[idx + 1]!,
						depth,
						blocks,
					});
				}
				return;
			}

			const subtree = subtrees[idx]!;
			if (subtree === null) {
				return;
			}

			const childLpath = idx === 0 ? lpath : keys[idx - 1]!;
			const childRpath = idx === len ? rpath : keys[idx]!;
			const child = await this.#loadChild(subtree, curHeight, childLpath, childRpath, depth);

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
	async diff(other: AsyncMst): Promise<MstDiffResult> {
		if (isSameCidLink(this.#root, other.#root)) {
			return {
				newBlocks: new BlockMap(),
				removedNodes: [],
				ops: [],
			};
		}

		const { created, deleted, newBlocks, removedNodes } = await this.#diffNodes(other);
		return { newBlocks, removedNodes, ops: computeRecordDeltas(created, deleted) };
	}

	/**
	 * computes node-level block changes between this tree and `other` without building record deltas
	 *
	 * @param other target MST handle
	 * @returns new node blocks and removed node CIDs
	 * @internal
	 */
	async _diffBlocks(other: AsyncMst): Promise<{ newBlocks: BlockMap; removedNodes: CidLink[] }> {
		if (isSameCidLink(this.#root, other.#root)) {
			return {
				newBlocks: new BlockMap(),
				removedNodes: [],
			};
		}

		const { newBlocks, removedNodes } = await this.#diffNodes(other);
		return { newBlocks, removedNodes };
	}

	async #diffNodes(other: AsyncMst): Promise<{
		created: CidMap<MSTNode>;
		deleted: CidMap<MSTNode>;
		newBlocks: BlockMap;
		removedNodes: CidLink[];
	}> {
		const created = new CidMap<MSTNode>();
		const deleted = new CidMap<MSTNode>();
		const visitedA = new CidSet();
		const visitedB = new CidSet();

		const [rootA, rootB] = await Promise.all([this.#load(this.#root), other.#load(other.#root)]);

		visitedA.add(CID.toLinkBytes(this.#root));
		visitedB.add(CID.toLinkBytes(other.#root));

		if (rootA.isEmpty) {
			deleted.set(CID.toLinkBytes(rootA.cid), rootA);
			await other.#collectSubtree(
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
			await this.#collectSubtree(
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

			await AsyncMst.#diffWalkers(this, other, walkerA, walkerB, created, deleted, visitedA, visitedB);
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
	async verify(): Promise<void> {
		const root = await this.#load(this.#root);
		if (root.isEmpty) {
			return;
		}

		if (this.#trusted) {
			validateNodeHeights(root);
		}

		const visited = new CidSet();
		visited.add(CID.toLinkBytes(this.#root));

		await this.#verifySubtree(
			root,
			root.requireHeight(),
			NodeWalker.PATH_MIN,
			NodeWalker.PATH_MAX,
			0,
			visited,
		);
	}

	// #region internal helpers

	#withRoot(root: CidLink): AsyncMst {
		return new AsyncMst(
			this.#source,
			root,
			this.#verifyBlocks,
			this.#trusted,
			this.#cache,
			this.#staged,
			this.#inflight,
		);
	}

	#stage(node: MSTNode): MSTNode {
		const cidBytes = CID.toLinkBytes(node.cid);
		this.#staged.set(cidBytes, node);
		return node;
	}

	#load(cid: CidLink): Promise<MSTNode> {
		const rawCid = assertDagCborCid(cid);

		const staged = this.#staged.get(rawCid);
		if (staged !== undefined) {
			return Promise.resolve(staged);
		}

		const cached = this.#cache.get(rawCid);
		if (cached !== undefined) {
			return Promise.resolve(cached);
		}

		const inflight = this.#inflight.get(rawCid);
		if (inflight !== undefined) {
			return inflight;
		}

		const promise = (async () => {
			try {
				const bytes = await this.#source.get(cid);
				if (bytes === null) {
					throw new MissingBlockError(cid.$link, 'mst-node');
				}

				const node = decodeNodeBlock(cid, bytes, {
					verifyBlocks: this.#verifyBlocks,
					validateHeights: !this.#trusted,
				});
				this.#cache.put(rawCid, node);
				return node;
			} finally {
				this.#inflight.delete(rawCid);
			}
		})();

		this.#inflight.set(rawCid, promise);
		return promise;
	}

	async #loadUncached(cid: CidLink): Promise<MSTNode> {
		const rawCid = assertDagCborCid(cid);

		const staged = this.#staged.get(rawCid);
		if (staged !== undefined) {
			return staged;
		}

		const cached = this.#cache.get(rawCid);
		if (cached !== undefined) {
			return cached;
		}

		const inflight = this.#inflight.get(rawCid);
		if (inflight !== undefined) {
			return await inflight;
		}

		const bytes = await this.#source.get(cid);
		if (bytes === null) {
			throw new MissingBlockError(cid.$link, 'mst-node');
		}

		return decodeNodeBlock(cid, bytes, {
			verifyBlocks: this.#verifyBlocks,
			validateHeights: !this.#trusted,
		});
	}

	async #loadMany(cids: readonly CidLink[]): Promise<MSTNode[]> {
		return await this.#fetchMany(cids, true);
	}

	async #loadManyUncached(cids: readonly CidLink[]): Promise<MSTNode[]> {
		return await this.#fetchMany(cids, false);
	}

	async #fetchMany(cids: readonly CidLink[], cache: boolean): Promise<MSTNode[]> {
		const len = cids.length;
		if (len === 0) {
			return [];
		}

		if (len === 1) {
			return [cache ? await this.#load(cids[0]!) : await this.#loadUncached(cids[0]!)];
		}

		const results = Array.from<MSTNode | undefined>({ length: len });
		const inflightIndices: number[] = [];
		const inflightPromises: Promise<MSTNode>[] = [];
		const missingIndices: number[] = [];
		const missingCids: CidLink[] = [];
		const missingRaw: Uint8Array[] = [];

		for (let i = 0; i < len; i++) {
			const cid = cids[i]!;
			const rawCid = assertDagCborCid(cid);

			const staged = this.#staged.get(rawCid);
			if (staged !== undefined) {
				results[i] = staged;
				continue;
			}

			const cached = this.#cache.get(rawCid);
			if (cached !== undefined) {
				results[i] = cached;
				continue;
			}

			const inflight = this.#inflight.get(rawCid);
			if (inflight !== undefined) {
				inflightIndices.push(i);
				inflightPromises.push(inflight);
				continue;
			}

			missingIndices.push(i);
			missingCids.push(cid);
			missingRaw.push(rawCid);
		}

		const inflightPromise = inflightPromises.length > 0 ? Promise.all(inflightPromises) : null;

		if (missingCids.length > 0) {
			const fetched =
				this.#source.getMany !== undefined
					? await this.#source.getMany(missingCids)
					: await Promise.all(missingCids.map((cid) => this.#source.get(cid)));

			for (let i = 0, ml = missingCids.length; i < ml; i++) {
				const cid = missingCids[i]!;
				const bytes = fetched[i] ?? null;
				if (bytes === null) {
					throw new MissingBlockError(cid.$link, 'mst-node');
				}

				const node = decodeNodeBlock(cid, bytes, {
					verifyBlocks: this.#verifyBlocks,
					validateHeights: !this.#trusted,
				});
				if (cache) {
					this.#cache.put(missingRaw[i]!, node);
				}
				results[missingIndices[i]!] = node;
			}
		}

		if (inflightPromise !== null) {
			const inflightNodes = await inflightPromise;
			for (let i = 0, il = inflightNodes.length; i < il; i++) {
				results[inflightIndices[i]!] = inflightNodes[i]!;
			}
		}

		const resolved: MSTNode[] = [];
		for (let i = 0; i < len; i++) {
			resolved.push(results[i]!);
		}

		return resolved;
	}

	async #findPath(key: string, collectBlocks: BlockMap | null): Promise<CidLink | null> {
		assertMstKey(key);

		const root = await this.#load(this.#root);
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
			node = await this.#loadChild(subtree, curHeight, childLpath, childRpath, depth);
			curHeight -= 1;
			lpath = childLpath;
			rpath = childRpath;
			depth += 1;
		}
	}

	async #loadChild(
		cid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
	): Promise<MSTNode> {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const child = await this.#load(cid);
		if (!this.#trusted) {
			validateChildNode(child, parentHeight, lpath, rpath);
		}

		return child;
	}

	// walks the rightmost edge of `leftCid` and leftmost edge of `rightCid` in lockstep, batching both loads
	// via `getMany` at each level until both spines terminate
	async #collectMergeBoundary(options: {
		leftCid: CidLink | null;
		rightCid: CidLink | null;
		parentHeight: number;
		leftLpath: string;
		splitKey: string;
		rightRpath: string;
		depth: number;
		blocks: BlockMap;
	}): Promise<void> {
		const { splitKey, blocks } = options;
		let lCid = options.leftCid;
		let rCid = options.rightCid;
		let curParentHeight = options.parentHeight;
		let curLeftLpath = options.leftLpath;
		let curRightRpath = options.rightRpath;
		let curDepth = options.depth;

		while (lCid !== null || rCid !== null) {
			curDepth += 1;
			if (curDepth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${curDepth}`);
			}

			let lNode: MSTNode | null = null;
			let rNode: MSTNode | null = null;

			if (lCid !== null && rCid !== null) {
				const [l, r] = await this.#loadMany([lCid, rCid]);
				lNode = l!;
				rNode = r!;
			} else if (lCid !== null) {
				lNode = await this.#load(lCid);
			} else {
				rNode = await this.#load(rCid!);
			}

			if (lNode !== null) {
				if (!this.#trusted) {
					validateChildNode(lNode, curParentHeight, curLeftLpath, splitKey);
				}
				blocks.set(lNode.cid, lNode.bytes);

				const len = lNode.keys.length;
				lCid = lNode.subtrees[len]!;
				if (len > 0) {
					curLeftLpath = lNode.keys[len - 1]!;
				}
			}

			if (rNode !== null) {
				if (!this.#trusted) {
					validateChildNode(rNode, curParentHeight, splitKey, curRightRpath);
				}
				blocks.set(rNode.cid, rNode.bytes);

				const len = rNode.keys.length;
				rCid = rNode.subtrees[0]!;
				if (len > 0) {
					curRightRpath = rNode.keys[0]!;
				}
			}

			curParentHeight -= 1;
		}
	}

	// #region mutations

	async #putHere(
		node: MSTNode,
		key: string,
		val: CidLink,
		keyHeight: number,
		depth: number,
	): Promise<MSTNode> {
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

		const [lsub, rsub] = await this.#splitOnKey(node.subtrees[idx]!, key, depth);

		return this.#stage(
			MSTNode._trusted(
				insertAt(node.keys, idx, key),
				insertAt(node.values, idx, val),
				[...node.subtrees.slice(0, idx), lsub, rsub, ...node.subtrees.slice(idx + 1)],
				keyHeight,
			),
		);
	}

	async #putRecursive(
		node: MSTNode,
		key: string,
		val: CidLink,
		keyHeight: number,
		treeHeight: number,
		depth: number,
	): Promise<MSTNode> {
		if (keyHeight > treeHeight) {
			if (keyHeight - treeHeight > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; height=${keyHeight}`);
			}

			const parent = this.#stage(MSTNode._trusted([], [], [node.cid], null));
			return await this.#putRecursive(parent, key, val, keyHeight, treeHeight + 1, depth);
		}

		if (keyHeight < treeHeight) {
			const nextDepth = depth + 1;
			if (nextDepth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
			}

			const idx = node.lowerBound(key);
			const oldSubCid = node.subtrees[idx]!;
			const subNode = oldSubCid !== null ? await this.#load(oldSubCid) : MSTNode.empty();

			const updatedSub = await this.#putRecursive(subNode, key, val, keyHeight, treeHeight - 1, nextDepth);
			const updatedSubCid = updatedSub.cid;

			if (oldSubCid !== null && isSameCidLink(oldSubCid, updatedSubCid)) {
				return node;
			}

			return this.#stage(
				MSTNode._trusted(node.keys, node.values, replaceAt(node.subtrees, idx, updatedSubCid), node.height),
			);
		}

		return await this.#putHere(node, key, val, keyHeight, depth);
	}

	async #splitOnKey(
		nodeCid: CidLink | null,
		key: string,
		depth: number,
	): Promise<[CidLink | null, CidLink | null]> {
		if (nodeCid === null) {
			return [null, null];
		}

		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const node = await this.#load(nodeCid);
		const height = node.height;
		const idx = node.lowerBound(key);
		const [lsub, rsub] = await this.#splitOnKey(node.subtrees[idx]!, key, nextDepth);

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

	async #squashTop(node: MSTNode, depth: number): Promise<MSTNode> {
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

		return await this.#squashTop(await this.#load(subtree), nextDepth);
	}

	async #deleteRecursive(
		node: MSTNode,
		key: string,
		keyHeight: number,
		treeHeight: number,
		depth: number,
	): Promise<MSTNode | null> {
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

			const updatedSub = await this.#deleteRecursive(
				await this.#load(oldSubCid),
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

		const merged = await this.#merge(node.subtrees[idx]!, node.subtrees[idx + 1]!, depth);
		const updated = MSTNode._trusted(
			removeAt(node.keys, idx),
			removeAt(node.values, idx),
			[...node.subtrees.slice(0, idx), merged, ...node.subtrees.slice(idx + 2)],
			keyHeight,
		);

		return updated.isEmpty ? null : this.#stage(updated);
	}

	async #merge(leftCid: CidLink | null, rightCid: CidLink | null, depth: number): Promise<CidLink | null> {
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

		const [left, right] = await this.#loadMany([leftCid, rightCid]);

		const leftHeight = left!.height;
		const rightHeight = right!.height;

		if (left!.keys.length > 0 && right!.keys.length > 0 && leftHeight !== rightHeight) {
			throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
		}

		const mergedBoundary = await this.#merge(
			left!.subtrees[left!.subtrees.length - 1]!,
			right!.subtrees[0]!,
			nextDepth,
		);

		const merged = MSTNode._trusted(
			[...left!.keys, ...right!.keys],
			[...left!.values, ...right!.values],
			[...left!.subtrees.slice(0, -1), mergedBoundary, ...right!.subtrees.slice(1)],
			left!.keys.length > 0 ? leftHeight : rightHeight,
		);

		return merged.isEmpty ? null : this.#stage(merged).cid;
	}

	async #applyAt(
		node: MSTNode | null,
		height: number,
		sorted: readonly PreparedMstOp[],
		lo: number,
		hi: number,
		depth: number,
	): Promise<CidLink | null> {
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

		// prefetch only child subtrees that will definitely be loaded (avoids MissingBlockError on partial proof stores)
		let prefetched: CidMap<MSTNode> | null = null;
		if (node !== null && height > 0) {
			const prefetch: CidLink[] = [];
			let pi = lo;
			let lastPushed = -1;

			for (let idx = 0; idx <= oldLen && pi < hi; idx++) {
				const bound = idx < oldLen ? oldKeys[idx]! : null;
				let touched = false;

				if (bound !== null) {
					while (pi < hi && sorted[pi]!.key < bound) {
						const op = sorted[pi]!;
						if (op.height < height || (op.height === height && op.type === 'set')) {
							touched = true;
						}
						pi++;
					}
				} else {
					while (pi < hi) {
						const op = sorted[pi]!;
						if (op.height < height || (op.height === height && op.type === 'set')) {
							touched = true;
						}
						pi++;
					}
				}

				const matchDelete =
					bound !== null &&
					pi < hi &&
					sorted[pi]!.key === bound &&
					sorted[pi]!.height === height &&
					sorted[pi]!.type === 'delete';

				if (bound !== null && pi < hi && sorted[pi]!.key === bound) {
					pi++;
				}

				const leftSub = oldSubs[idx]!;
				const rightSub = matchDelete ? oldSubs[idx + 1]! : null;
				// `#merge` only loads children when both sides are non-null
				const mergeLoadsBoth = matchDelete && leftSub !== null && rightSub !== null;

				if ((touched || mergeLoadsBoth) && leftSub !== null && idx !== lastPushed) {
					prefetch.push(leftSub);
					lastPushed = idx;
				}

				if (mergeLoadsBoth && rightSub !== null) {
					prefetch.push(rightSub);
					lastPushed = idx + 1;
				}
			}

			if (prefetch.length > 1) {
				const loaded = await this.#loadMany(prefetch);
				prefetched = new CidMap();
				for (let i = 0, len = prefetch.length; i < len; i++) {
					prefetched.set(CID.toLinkBytes(prefetch[i]!), loaded[i]!);
				}
			}
		}

		const newKeys: string[] = [];
		const newVals: CidLink[] = [];
		const newSubs: (CidLink | null)[] = [];

		let oi = 0;
		let opi = lo;
		let nextAtLevel = lo;
		let curSub: CidLink | null = oldSubs[0]!;
		let changed = node === null;

		const applySubIfNeeded = (
			subCid: CidLink | null,
			subLo: number,
			subHi: number,
		): Promise<CidLink | null> | null => {
			if (
				subLo >= subHi ||
				height <= 0 ||
				!hasOpAtOrBelow(sorted, subLo, subHi, height - 1, subCid === null)
			) {
				return null;
			}

			const subNode = subCid === null ? null : (prefetched?.get(CID.toLinkBytes(subCid)) ?? null);
			return subNode !== null
				? this.#applyAt(subNode, height - 1, sorted, subLo, subHi, depth + 1)
				: this.#loadAndApplyAt(subCid, height - 1, sorted, subLo, subHi, depth + 1);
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

				const pending = applySubIfNeeded(curSub, opi, splitIdx);
				const updatedSub = pending !== null ? await pending : curSub;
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
				const pending = applySubIfNeeded(curSub, opi, nextAtLevel);
				const updatedLeft = pending !== null ? await pending : curSub;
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
					curSub = await this.#merge(updatedLeft, oldSubs[oi + 1]!, depth);
				}
				oi++;
			} else if (hasOpAtLevel) {
				// guaranteed `type === 'set'` because nonexistent deletes at `height` are skipped above
				const op = sorted[nextAtLevel]!;
				if (op.type !== 'set') {
					continue;
				}
				changed = true;

				const [lHalf, rHalf] = await this.#splitOnKey(curSub, op.key, depth);
				const pending = applySubIfNeeded(lHalf, opi, nextAtLevel);
				const updatedLeft = pending !== null ? await pending : lHalf;
				opi = nextAtLevel + 1;

				newSubs.push(updatedLeft);
				newKeys.push(op.key);
				newVals.push(op.value);
				curSub = rHalf;
			} else {
				const pending = applySubIfNeeded(curSub, opi, hi);
				const updatedLast: CidLink | null = pending !== null ? await pending : curSub;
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

	async #loadAndApplyAt(
		subCid: CidLink | null,
		height: number,
		sorted: readonly PreparedMstOp[],
		lo: number,
		hi: number,
		depth: number,
	): Promise<CidLink | null> {
		const subNode = subCid !== null ? await this.#load(subCid) : null;
		return await this.#applyAt(subNode, height, sorted, lo, hi, depth);
	}

	// #endregion

	// #region traversals & diff

	async #verifySubtree(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidSet,
	): Promise<void> {
		const keys = node.keys;
		const subtrees = node.subtrees;
		const len = keys.length;

		const childCids: CidLink[] = [];
		const childBounds: [lpath: string, rpath: string][] = [];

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

			childCids.push(sub);
			childBounds.push([i === 0 ? lpath : keys[i - 1]!, i === len ? rpath : keys[i]!]);
		}

		if (childCids.length === 0) {
			return;
		}

		const children = await this.#loadManyUncached(childCids);
		for (let i = 0, cl = children.length; i < cl; i++) {
			const child = children[i]!;
			const [childLpath, childRpath] = childBounds[i]!;
			validateChildNode(child, curHeight, childLpath, childRpath);
			if (this.#trusted) {
				validateNodeHeights(child);
			}
			await this.#verifySubtree(child, curHeight - 1, childLpath, childRpath, depth + 1, visited);
		}
	}

	async #collectSubtree(
		node: MSTNode,
		curHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		out: CidMap<MSTNode>,
		visited: CidSet,
	): Promise<void> {
		out.set(CID.toLinkBytes(node.cid), node);

		const keys = node.keys;
		const subtrees = node.subtrees;
		const len = keys.length;

		const childCids: CidLink[] = [];
		const childBounds: [lpath: string, rpath: string][] = [];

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

			childCids.push(sub);
			childBounds.push([i === 0 ? lpath : keys[i - 1]!, i === len ? rpath : keys[i]!]);
		}

		if (childCids.length === 0) {
			return;
		}

		const children = await this.#loadMany(childCids);
		for (let i = 0, cl = children.length; i < cl; i++) {
			const child = children[i]!;
			const [childLpath, childRpath] = childBounds[i]!;
			if (!this.#trusted) {
				validateChildNode(child, curHeight, childLpath, childRpath);
			}
			await this.#collectSubtree(child, curHeight - 1, childLpath, childRpath, depth + 1, out, visited);
		}
	}

	async #loadChildVisited(
		cid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidSet,
	): Promise<MSTNode> {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const cidBytes = assertDagCborCid(cid);
		if (!visited.add(cidBytes)) {
			throw new VisitedCidError(cid.$link);
		}

		const child = await this.#load(cid);
		if (!this.#trusted) {
			validateChildNode(child, parentHeight, lpath, rpath);
		}

		return child;
	}

	async #loadChildVisitedUncached(
		cid: CidLink,
		parentHeight: number,
		lpath: string,
		rpath: string,
		depth: number,
		visited: CidSet,
	): Promise<MSTNode> {
		const nextDepth = depth + 1;
		if (nextDepth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${nextDepth}`);
		}

		const cidBytes = assertDagCborCid(cid);
		if (!visited.add(cidBytes)) {
			throw new VisitedCidError(cid.$link);
		}

		const child = await this.#loadUncached(cid);
		if (!this.#trusted) {
			validateChildNode(child, parentHeight, lpath, rpath);
		}

		return child;
	}

	static async #diffWalkers(
		treeA: AsyncMst,
		treeB: AsyncMst,
		a: NodeWalker,
		b: NodeWalker,
		created: CidMap<MSTNode>,
		deleted: CidMap<MSTNode>,
		visitedA: CidSet,
		visitedB: CidSet,
	): Promise<void> {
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

						const child = await treeA.#load(aSub);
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

						const child = await treeB.#load(bSub);
						b.down(child, treeB.#trusted);
						created.set(cidBytes, child);
					} else {
						b.rightOrUp();
					}
				}
			}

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
					const [aChild, bChild] = await Promise.all([treeA.#load(aSub), treeB.#load(bSub)]);

					const aSubWalker = a.createSubtreeWalker(aChild, treeA.#trusted);
					const bSubWalker = b.createSubtreeWalker(bChild, treeB.#trusted);
					await AsyncMst.#diffWalkers(
						treeA,
						treeB,
						aSubWalker,
						bSubWalker,
						created,
						deleted,
						visitedA,
						visitedB,
					);
				}
			} else if (aSub !== null) {
				const aChild = await treeA.#loadChildVisited(aSub, a.height, a.lpath, a.rpath, a.depth, visitedA);
				await treeA.#collectSubtree(aChild, a.height - 1, a.lpath, a.rpath, a.depth + 1, deleted, visitedA);
			} else if (bSub !== null) {
				const bChild = await treeB.#loadChildVisited(bSub, b.height, b.lpath, b.rpath, b.depth, visitedB);
				await treeB.#collectSubtree(bChild, b.height - 1, b.lpath, b.rpath, b.depth + 1, created, visitedB);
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
