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
	type NodeFrame,
	type PreparedMstOp,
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
import { type MutationLoader, type MutationOutcome, NotLoaded, applyPreparedOps } from './mutate.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import { OverlayAsyncSource } from './overlay.ts';
import type {
	MstApplyResult,
	MstDiffResult,
	MstOptions,
	MstProofResult,
	MstRangeOptions,
	MstWriteOp,
} from './types.ts';
import { NodeWalker, matchesLower, matchesUpper, normalizeRange, validateChildNode } from './walker.ts';

type PrefetchCursor =
	| { kind: 'search'; cid: CidLink; op: PreparedMstOp; lpath: string; rpath: string }
	| { kind: 'merge'; lCid: CidLink; rCid: CidLink; lpath: string; splitKey: string; rpath: string };

class CacheOnlyLoader implements MutationLoader {
	readonly #cache: CidLruCache<MSTNode>;
	pinned: CidMap<MSTNode> | null = null;
	knownMissing: CidSet | null = null;

	constructor(cache: CidLruCache<MSTNode>) {
		this.#cache = cache;
	}

	load(cid: CidLink): MSTNode {
		const raw = assertDagCborCid(cid);
		const node = this.pinned?.get(raw) ?? this.#cache.get(raw);
		if (node === undefined) {
			if (this.knownMissing !== null && this.knownMissing.has(raw)) {
				throw new MissingBlockError(cid.$link, 'mst-node');
			}
			throw new NotLoaded(cid);
		}
		return node;
	}
}

/** asynchronous read-only MST handle backed by an {@link AsyncBlockSource} */
export class AsyncMst {
	readonly #source: AsyncBlockSource;
	readonly #root: CidLink;
	readonly #verifyBlocks: boolean;
	readonly #trusted: boolean;
	readonly #cache: CidLruCache<MSTNode>;
	readonly #inflight: CidMap<Promise<MSTNode>>;
	readonly #fastLoader: CacheOnlyLoader;

	private constructor(
		source: AsyncBlockSource,
		root: CidLink,
		verifyBlocks: boolean,
		trusted: boolean,
		cache: CidLruCache<MSTNode>,
		inflight: CidMap<Promise<MSTNode>>,
		fastLoader: CacheOnlyLoader,
	) {
		this.#source = source;
		this.#root = root;
		this.#verifyBlocks = verifyBlocks;
		this.#trusted = trusted;
		this.#cache = cache;
		this.#inflight = inflight;
		this.#fastLoader = fastLoader;
	}

	/**
	 * opens an MST rooted at `root`
	 *
	 * @param source async block source
	 * @param root MST root CID
	 * @param options MST options
	 * @returns async MST handle
	 * @throws {RepoError} if `root` is not a valid DAG-CBOR CIDv1
	 */
	static open(source: AsyncBlockSource, root: CidLink, options?: MstOptions): AsyncMst {
		assertDagCborCid(root);

		const verifyBlocks = options?.verifyBlocks ?? true;
		const trusted = options?.trusted ?? false;
		const cacheSize = options?.cacheSize ?? DEFAULT_CACHE_SIZE;
		const cache = new CidLruCache<MSTNode>(cacheSize);

		return new AsyncMst(source, root, verifyBlocks, trusted, cache, new CidMap(), new CacheOnlyLoader(cache));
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

		const cache = new CidLruCache<MSTNode>(cacheSize);
		cache.put(CID.toLinkBytes(EMPTY_NODE_CID), MSTNode.empty());

		return new AsyncMst(
			OverlayAsyncSource.extend(source, getEmptyBlockMap(), EMPTY_NODE_CID),
			EMPTY_NODE_CID,
			verifyBlocks,
			trusted,
			cache,
			new CidMap(),
			new CacheOnlyLoader(cache),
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
	async get(key: string): Promise<CidLink | null> {
		return await this.#findPath(key, null);
	}

	/**
	 * looks up value CIDs for multiple keys, batching sibling node loads per tree level via `getMany`
	 *
	 * @param keys MST keys (`collection/rkey`)
	 * @returns positional array of value CIDs or null
	 * @internal
	 */
	async _getMany(keys: readonly string[]): Promise<(CidLink | null)[]> {
		const count = keys.length;
		if (count === 0) {
			return [];
		}
		if (count === 1) {
			return [await this.get(keys[0]!)];
		}

		const heights: number[] = [];
		for (let i = 0; i < count; i++) {
			const key = keys[i]!;
			assertMstKey(key);
			heights.push(getKeyHeight(key));
		}

		const results: (CidLink | null)[] = Array.from({ length: count }, () => null);
		const root = await this.#load(this.#root);
		if (root.isEmpty) {
			return results;
		}

		let curHeight = root.requireHeight();
		let depth = 0;

		interface GetCursor {
			index: number;
			key: string;
			keyHeight: number;
			cid: CidLink;
			lpath: string;
			rpath: string;
		}

		let frontier: GetCursor[] = [];

		const stepNode = (
			node: MSTNode,
			index: number,
			key: string,
			keyHeight: number,
			height: number,
			lpath: string,
			rpath: string,
			out: GetCursor[],
		): void => {
			if (keyHeight > height) {
				return;
			}

			const idx = node.lowerBound(key);
			const nKeys = node.keys;
			const len = nKeys.length;
			if (idx < len && nKeys[idx] === key) {
				results[index] = node.values[idx]!;
				return;
			}

			if (keyHeight === height) {
				return;
			}

			const sub = node.subtrees[idx]!;
			if (sub !== null) {
				out.push({
					index,
					key,
					keyHeight,
					cid: sub,
					lpath: idx === 0 ? lpath : nKeys[idx - 1]!,
					rpath: idx === len ? rpath : nKeys[idx]!,
				});
			}
		};

		for (let i = 0; i < count; i++) {
			stepNode(root, i, keys[i]!, heights[i]!, curHeight, PATH_MIN, PATH_MAX, frontier);
		}

		while (frontier.length > 0) {
			depth++;
			if (depth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
			}

			const cids: CidLink[] = [];
			for (let i = 0, fl = frontier.length; i < fl; i++) {
				cids.push(frontier[i]!.cid);
			}

			const nodes = await this.#loadMany(cids);
			const nextFrontier: GetCursor[] = [];

			for (let i = 0, fl = frontier.length; i < fl; i++) {
				const cursor = frontier[i]!;
				const node = nodes[i]!;
				if (!this.#trusted) {
					validateChildNode(node, curHeight, cursor.lpath, cursor.rpath);
				}
				stepNode(
					node,
					cursor.index,
					cursor.key,
					cursor.keyHeight,
					curHeight - 1,
					cursor.lpath,
					cursor.rpath,
					nextFrontier,
				);
			}

			frontier = nextFrontier;
			curHeight--;
		}

		return results;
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
	async apply(ops: readonly MstWriteOp[]): Promise<MstApplyResult<AsyncMst>> {
		if (ops.length === 0) {
			return {
				root: this.#root,
				tree: this,
				newBlocks: new BlockMap(),
				removedNodes: [],
			};
		}

		const { sorted, maxSetHeight } = prepareBatchOps(ops);

		// fast path: if the root is already cached, attempt the synchronous core directly with zero awaits
		if (this.#cache.get(CID.toLinkBytes(this.#root)) !== undefined) {
			try {
				const outcome = applyPreparedOps(this.#fastLoader, this.#root, sorted, maxSetHeight, {
					trusted: this.#trusted,
				});
				return this.#finishApply(outcome);
			} catch (err) {
				if (!(err instanceof NotLoaded)) {
					throw err;
				}
			}
		}

		// cold/partial-cache path: batch-prefetch touched blocks level-by-level into a pinned map, then run sync core
		const pinned = new CidMap<MSTNode>();
		const knownMissing = new CidSet();
		await this.#prefetchForOps(sorted, pinned, knownMissing);

		const loader = new CacheOnlyLoader(this.#cache);
		loader.pinned = pinned;
		loader.knownMissing = knownMissing;

		while (true) {
			try {
				const outcome = applyPreparedOps(loader, this.#root, sorted, maxSetHeight, {
					trusted: this.#trusted,
				});
				return this.#finishApply(outcome);
			} catch (err) {
				if (!(err instanceof NotLoaded)) {
					throw err;
				}

				const [loaded] = await this.#loadManySoft([err.cid], pinned, knownMissing);
				if (loaded === null) {
					throw new MissingBlockError(err.cid.$link, 'mst-node');
				}
			}
		}
	}

	/**
	 * iterates over `[key, value]` entries in key order
	 *
	 * @param options range, direction, and limit options
	 * @returns async iterator of `[key, value]` pairs
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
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
	 * iterates over distinct collections in ascending order (O(log N) per collection)
	 *
	 * @returns async iterator of collection names
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
	 */
	async *collections(): AsyncIterableIterator<string> {
		let gte: string | undefined;

		while (true) {
			const next = await this.entries({ gte, limit: 1 }).next();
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
	 * @returns async iterator of {@link MSTNode}
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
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
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a descended node is invalid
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
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a descended node is invalid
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
		let lpath = PATH_MIN;
		let rpath = PATH_MAX;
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
	 * computes the difference from this tree to `other`
	 *
	 * @param other target MST handle
	 * @returns new node blocks, removed node CIDs, and record deltas
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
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
			await other.#collectSubtree(rootB, rootB.requireHeight(), PATH_MIN, PATH_MAX, 0, created, visitedB);
		} else if (rootB.isEmpty) {
			created.set(CID.toLinkBytes(rootB.cid), rootB);
			await this.#collectSubtree(rootA, rootA.requireHeight(), PATH_MIN, PATH_MAX, 0, deleted, visitedA);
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
	 * verifies all MST structural invariants across the entire tree, ignoring `trusted`
	 *
	 * @throws {MissingBlockError} if a referenced node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node CID is visited more than once
	 * @throws {InvalidMstNodeError} if a node is invalid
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

		await this.#verifySubtree(root, root.requireHeight(), PATH_MIN, PATH_MAX, 0, visited);
	}

	// #region internal helpers

	#finishApply(outcome: MutationOutcome): MstApplyResult<AsyncMst> {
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
				? OverlayAsyncSource.extend(this.#source, outcome.newBlocks, outcome.root)
				: this.#source;

		return {
			root: outcome.root,
			tree: new AsyncMst(
				nextSource,
				outcome.root,
				this.#verifyBlocks,
				this.#trusted,
				this.#cache,
				this.#inflight,
				this.#fastLoader,
			),
			newBlocks: outcome.newBlocks,
			removedNodes: outcome.removedNodes,
		};
	}

	#load(cid: CidLink): Promise<MSTNode> {
		const rawCid = assertDagCborCid(cid);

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
		const missingPairs: number[] = [];
		const missingCids: CidLink[] = [];
		const missingRaw: Uint8Array[] = [];
		const dedup = new CidMap<number>();

		for (let i = 0; i < len; i++) {
			const cid = cids[i]!;
			const rawCid = assertDagCborCid(cid);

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

			const dupIdx = dedup.get(rawCid);
			if (dupIdx !== undefined) {
				missingPairs.push(i, dupIdx);
				continue;
			}

			const slot = missingCids.length;
			dedup.set(rawCid, slot);
			missingPairs.push(i, slot);
			missingCids.push(cid);
			missingRaw.push(rawCid);
		}

		const inflightPromise = inflightPromises.length > 0 ? Promise.all(inflightPromises) : null;

		if (missingCids.length > 0) {
			const fetched =
				this.#source.getMany !== undefined
					? await this.#source.getMany(missingCids)
					: await Promise.all(missingCids.map((cid) => this.#source.get(cid)));

			const decoded: MSTNode[] = [];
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
				decoded.push(node);
			}

			for (let i = 0, pl = missingPairs.length; i < pl; i += 2) {
				results[missingPairs[i]!] = decoded[missingPairs[i + 1]!]!;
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

	// non-throwing batch loader for mutation prefetching: pins loaded nodes against LRU eviction and records
	// missing CIDs without failing early on blocks the mutation may not actually need
	async #loadManySoft(
		cids: readonly CidLink[],
		pinned: CidMap<MSTNode>,
		knownMissing: CidSet,
	): Promise<(MSTNode | null)[]> {
		const len = cids.length;
		if (len === 0) {
			return [];
		}

		const results: (MSTNode | null | undefined)[] = Array.from({ length: len });
		const inflightIndices: number[] = [];
		const inflightRaw: Uint8Array[] = [];
		const inflightPromises: Promise<MSTNode | null>[] = [];
		const missingPairs: number[] = [];
		const missingCids: CidLink[] = [];
		const missingRaw: Uint8Array[] = [];
		const dedup = new CidMap<number>();

		for (let i = 0; i < len; i++) {
			const cid = cids[i]!;
			const raw = assertDagCborCid(cid);

			const pin = pinned.get(raw);
			if (pin !== undefined) {
				results[i] = pin;
				continue;
			}

			const cached = this.#cache.get(raw);
			if (cached !== undefined) {
				pinned.set(raw, cached);
				results[i] = cached;
				continue;
			}

			if (knownMissing.has(raw)) {
				results[i] = null;
				continue;
			}

			const inflight = this.#inflight.get(raw);
			if (inflight !== undefined) {
				inflightIndices.push(i);
				inflightRaw.push(raw);
				inflightPromises.push(
					inflight.catch((err) => {
						if (err instanceof MissingBlockError) {
							return null;
						}
						throw err;
					}),
				);
				continue;
			}

			const dupIdx = dedup.get(raw);
			if (dupIdx !== undefined) {
				missingPairs.push(i, dupIdx);
				continue;
			}

			const slot = missingCids.length;
			dedup.set(raw, slot);
			missingPairs.push(i, slot);
			missingCids.push(cid);
			missingRaw.push(raw);
		}

		const inflightPromise = inflightPromises.length > 0 ? Promise.all(inflightPromises) : null;

		if (missingCids.length > 0) {
			let fetched: (Uint8Array | null)[];
			if (missingCids.length === 1) {
				fetched = [await this.#source.get(missingCids[0]!)];
			} else if (this.#source.getMany !== undefined) {
				fetched = await this.#source.getMany(missingCids);
			} else {
				fetched = await Promise.all(missingCids.map((cid) => this.#source.get(cid)));
			}

			const decoded: (MSTNode | null)[] = [];
			for (let i = 0, ml = missingCids.length; i < ml; i++) {
				const cid = missingCids[i]!;
				const raw = missingRaw[i]!;
				const bytes = fetched[i] ?? null;
				if (bytes === null) {
					knownMissing.add(raw);
					decoded.push(null);
					continue;
				}

				const node = decodeNodeBlock(cid, bytes, {
					verifyBlocks: this.#verifyBlocks,
					validateHeights: !this.#trusted,
				});
				pinned.set(raw, node);
				this.#cache.put(raw, node);
				decoded.push(node);
			}

			for (let i = 0, pl = missingPairs.length; i < pl; i += 2) {
				results[missingPairs[i]!] = decoded[missingPairs[i + 1]!]!;
			}
		}

		if (inflightPromise !== null) {
			const inflightNodes = await inflightPromise;
			for (let i = 0, il = inflightNodes.length; i < il; i++) {
				const node = inflightNodes[i]!;
				const raw = inflightRaw[i]!;
				if (node === null) {
					knownMissing.add(raw);
				} else {
					pinned.set(raw, node);
				}
				results[inflightIndices[i]!] = node;
			}
		}

		const resolved: (MSTNode | null)[] = [];
		for (let i = 0; i < len; i++) {
			resolved.push(results[i] ?? null);
		}

		return resolved;
	}

	async #prefetchForOps(
		ops: readonly PreparedMstOp[],
		pinned: CidMap<MSTNode>,
		knownMissing: CidSet,
	): Promise<void> {
		const [root] = await this.#loadManySoft([this.#root], pinned, knownMissing);
		if (root === undefined || root === null || root.isEmpty) {
			return;
		}

		let curHeight = root.requireHeight();
		let depth = 0;
		let frontier: PrefetchCursor[] = [];

		const enqueueFromNode = (
			node: MSTNode,
			op: PreparedMstOp,
			height: number,
			lpath: string,
			rpath: string,
			out: PrefetchCursor[],
		): void => {
			if (op.action === 'delete' && op.height > height) {
				return;
			}

			const idx = node.lowerBound(op.key);
			const keys = node.keys;
			const subs = node.subtrees;
			const len = keys.length;

			if (idx < len && keys[idx] === op.key) {
				if (op.action === 'delete') {
					const left = subs[idx]!;
					const right = subs[idx + 1]!;
					// paired merge: stop descending as soon as either side is null
					if (left !== null && right !== null) {
						out.push({
							kind: 'merge',
							lCid: left,
							rCid: right,
							lpath: idx === 0 ? lpath : keys[idx - 1]!,
							splitKey: op.key,
							rpath: idx + 1 === len ? rpath : keys[idx + 1]!,
						});
					} else if (len === 1 && (left !== null || right !== null)) {
						// deleting the sole key in a node may leave a keyless root requiring `squashTop`
						out.push({
							kind: 'search',
							cid: left ?? right,
							op,
							lpath,
							rpath,
						});
					}
				}
				return;
			}

			// absent deletes cannot exist below their own layer
			if (op.action === 'delete' && op.height === height) {
				return;
			}

			const sub = subs[idx]!;
			if (sub !== null) {
				out.push({
					kind: 'search',
					cid: sub,
					op,
					lpath: idx === 0 ? lpath : keys[idx - 1]!,
					rpath: idx === len ? rpath : keys[idx]!,
				});
			}
		};

		for (let i = 0, ol = ops.length; i < ol; i++) {
			enqueueFromNode(root, ops[i]!, curHeight, PATH_MIN, PATH_MAX, frontier);
		}

		while (frontier.length > 0) {
			depth++;
			if (depth > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
			}

			const cids: CidLink[] = [];
			for (let i = 0, fl = frontier.length; i < fl; i++) {
				const cursor = frontier[i]!;
				if (cursor.kind === 'search') {
					cids.push(cursor.cid);
				} else {
					cids.push(cursor.lCid, cursor.rCid);
				}
			}

			const nodes = await this.#loadManySoft(cids, pinned, knownMissing);
			const nextFrontier: PrefetchCursor[] = [];
			let ni = 0;

			for (let i = 0, fl = frontier.length; i < fl; i++) {
				const cursor = frontier[i]!;
				if (cursor.kind === 'search') {
					const node = nodes[ni++]!;
					if (node === null) {
						continue;
					}
					if (!this.#trusted) {
						validateChildNode(node, curHeight, cursor.lpath, cursor.rpath);
					}
					enqueueFromNode(node, cursor.op, curHeight - 1, cursor.lpath, cursor.rpath, nextFrontier);
					continue;
				}

				const lNode = nodes[ni++]!;
				const rNode = nodes[ni++]!;
				if (lNode !== null && !this.#trusted) {
					validateChildNode(lNode, curHeight, cursor.lpath, cursor.splitKey);
				}
				if (rNode !== null && !this.#trusted) {
					validateChildNode(rNode, curHeight, cursor.splitKey, cursor.rpath);
				}
				if (lNode === null || rNode === null) {
					continue;
				}

				const lNext = lNode.subtrees[lNode.keys.length]!;
				const rNext = rNode.subtrees[0]!;
				if (lNext !== null && rNext !== null) {
					nextFrontier.push({
						kind: 'merge',
						lCid: lNext,
						rCid: rNext,
						lpath: lNode.keys.length > 0 ? lNode.keys[lNode.keys.length - 1]! : cursor.lpath,
						splitKey: cursor.splitKey,
						rpath: rNode.keys.length > 0 ? rNode.keys[0]! : cursor.rpath,
					});
				}
			}

			frontier = nextFrontier;
			curHeight--;
		}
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
		let lpath = PATH_MIN;
		let rpath = PATH_MAX;
		let depth = 0;

		const keyHeight = getKeyHeight(key);

		while (true) {
			if (collectBlocks !== null) {
				collectBlocks.set(node.cid, node.bytes);
			}

			const idx = node.lowerBound(key);
			if (idx < node.keys.length && node.keys[idx] === key) {
				return node.values[idx]!;
			}

			// absent keys cannot exist below their own layer. verifiers of exclusion proofs go by key order alone
			// though, so those still have to descend to a null leaf
			if (collectBlocks === null && keyHeight >= curHeight) {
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
