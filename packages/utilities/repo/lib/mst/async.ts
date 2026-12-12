import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { MissingBlockError } from '../errors.ts';
import { type AsyncBlockSource, BlockMap, assertDagCborCid } from '../storage.ts';
import { CidMap } from '../utils/cid-map.ts';
import { CidLruCache } from '../utils/lru.ts';

import { BatchedSource } from './batch.ts';
import { TreeDiff } from './diff.ts';
import {
	DEFAULT_CACHE_SIZE,
	EMPTY_ASYNC_SOURCE,
	type PreparedMstOp,
	decodeNodeBlock,
	getEmptyBlockMap,
	isSameCidLink,
	prepareBatchOps,
	validateUniformKeyHeights,
} from './internal.ts';
import { assertMstKey, getKeyHeight } from './key.ts';
import { type MutationOutcome, NotLoaded, applyPreparedOps } from './mutate.ts';
import { EMPTY_NODE_CID, type MSTNode } from './node.ts';
import { OverlayAsyncSource } from './overlay.ts';
import {
	type NodePosition,
	childPosition,
	rootPosition,
	validateChildNode,
	validateNodeHeight,
} from './position.ts';
import { RangeScan } from './scan.ts';
import type {
	MstApplyResult,
	MstDiffResult,
	MstOptions,
	MstProofResult,
	MstRangeOptions,
	MstWriteOp,
} from './types.ts';

interface LoadOptions {
	cache: boolean;
	/** read right away instead of waiting for others to batch with */
	immediate?: boolean;
}

interface WalkFrame {
	node: MSTNode;
	position: NodePosition;
	below: WalkFrame | null;
}

/** asynchronous read-only MST handle backed by an {@link AsyncBlockSource} */
export class AsyncMst {
	readonly #source: AsyncBlockSource;
	readonly #batchedSource: BatchedSource;
	readonly #root: CidLink;
	readonly #verifyBlocks: boolean;
	readonly #trusted: boolean;
	readonly #cache: CidLruCache<MSTNode>;
	readonly #inflight = new CidMap<Promise<MSTNode>>();

	private constructor(
		source: AsyncBlockSource,
		root: CidLink,
		verifyBlocks: boolean,
		trusted: boolean,
		cache: CidLruCache<MSTNode>,
	) {
		this.#source = source;
		this.#batchedSource = new BatchedSource(source);
		this.#root = root;
		this.#verifyBlocks = verifyBlocks;
		this.#trusted = trusted;
		this.#cache = cache;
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

		return new AsyncMst(source, root, verifyBlocks, trusted, new CidLruCache(cacheSize));
	}

	/**
	 * creates an empty async MST handle
	 *
	 * @param source backing async block source
	 * @param options MST options
	 * @returns empty async MST handle
	 */
	static empty(source: AsyncBlockSource = EMPTY_ASYNC_SOURCE, options?: MstOptions): AsyncMst {
		const overlay = OverlayAsyncSource.extend(source, getEmptyBlockMap(), EMPTY_NODE_CID);
		return AsyncMst.open(overlay, EMPTY_NODE_CID, options);
	}

	/** MST root CID */
	get root(): CidLink {
		return this.#root;
	}

	/**
	 * looks up the value CID for a key
	 *
	 * lookups made at the same time are read together through `getMany`.
	 *
	 * @param key MST key (`collection/rkey`)
	 * @returns value CID, or null if absent
	 * @throws {InvalidMstKeyError} if `key` is invalid
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a descended node is invalid
	 */
	async get(key: string): Promise<CidLink | null> {
		return await this.#find(key, null);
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
			return { root: this.#root, tree: this, newBlocks: new BlockMap(), removedNodes: [] };
		}

		const { sorted, maxSetHeight } = prepareBatchOps(ops);
		const { root, changed, newNodes, newBlocks, removedNodes } = await this.#mutate(sorted, maxSetHeight);

		if (!changed) {
			return { root, tree: this, newBlocks, removedNodes };
		}

		for (const [raw, node] of newNodes.rawEntries()) {
			this.#cache.put(raw, node);
		}

		const source = OverlayAsyncSource.extend(this.#source, newBlocks, root);
		const tree = new AsyncMst(source, root, this.#verifyBlocks, this.#trusted, this.#cache);

		return { root, tree, newBlocks, removedNodes };
	}

	/**
	 * iterates over `[key, value]` entries in key order
	 *
	 * @param options range, direction, and limit options
	 * @returns async iterator of `[key, value]` pairs
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a node is invalid or linked more than once
	 */
	async *entries(options?: MstRangeOptions): AsyncIterableIterator<[key: string, value: CidLink]> {
		const scan = RangeScan.create(this.#root, options, { trusted: this.#trusted });
		if (scan === null) {
			return;
		}

		// full scans would only displace everything else in the cache
		const cache = !scan.isFullScan;

		while (scan.pending !== null) {
			scan.enter(await this.#load(scan.pending, { cache, immediate: true }));

			let entry: [key: string, value: CidLink] | null;
			while ((entry = scan.next()) !== null) {
				yield entry;
			}
		}
	}

	/**
	 * iterates over distinct collections in ascending order (O(log N) per collection)
	 *
	 * @returns async iterator of collection names
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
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
	 * @throws {InvalidMstNodeError} if a node is invalid or linked more than once
	 */
	async *nodes(): AsyncIterableIterator<MSTNode> {
		for await (const [node] of this.#walk()) {
			yield node;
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
		const value = await this.#find(key, (node) => blocks.set(node.cid, node.bytes));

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
		await this.#walkCovering(key, (node) => blocks.set(node.cid, node.bytes));
	}

	/**
	 * computes the difference from this tree to `other`
	 *
	 * @param other target MST handle
	 * @returns new node blocks, removed node CIDs, and record deltas
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {VisitedCidError} if a node shared by both trees is linked more than once
	 * @throws {InvalidMstNodeError} if a node is invalid or linked more than once
	 */
	async diff(other: AsyncMst): Promise<MstDiffResult> {
		if (isSameCidLink(this.#root, other.#root)) {
			return { newBlocks: new BlockMap(), removedNodes: [], ops: [] };
		}

		const [baseRoot, targetRoot] = await Promise.all([
			this.#load(this.#root, { cache: true }),
			other.#load(other.#root, { cache: true }),
		]);

		const diff = new TreeDiff(
			{ root: baseRoot, trusted: this.#trusted },
			{ root: targetRoot, trusted: other.#trusted },
		);

		while (!diff.done) {
			const [baseNodes, targetNodes] = await Promise.all([
				Promise.all(diff.base.map(async ({ cid }) => await this.#load(cid, { cache: true }))),
				Promise.all(diff.target.map(async ({ cid }) => await other.#load(cid, { cache: true }))),
			]);

			diff.advance(baseNodes, targetNodes);
		}

		return diff.result();
	}

	/**
	 * verifies all MST structural invariants across the entire tree, ignoring `trusted`
	 *
	 * @throws {MissingBlockError} if a referenced node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a node is invalid or linked more than once
	 */
	async verify(): Promise<void> {
		for await (const [node, position] of this.#walk()) {
			validateNodeHeight(node, position);
			if (this.#trusted) {
				validateUniformKeyHeights(node);
			}
		}
	}

	// #region internal helpers

	#load(cid: CidLink, options: LoadOptions): MSTNode | Promise<MSTNode> {
		const raw = assertDagCborCid(cid);

		const existing = this.#cache.get(raw) ?? this.#inflight.get(raw);
		if (existing !== undefined) {
			return existing;
		}

		const promise = this.#fetch(cid, raw, options).finally(() => {
			this.#inflight.delete(raw);
		});

		this.#inflight.set(raw, promise);
		return promise;
	}

	async #fetch(cid: CidLink, raw: Uint8Array, options: LoadOptions): Promise<MSTNode> {
		const bytes = await (options.immediate ? this.#source : this.#batchedSource).get(cid);
		if (bytes === null) {
			throw new MissingBlockError(cid.$link, 'mst-node');
		}

		const node = decodeNodeBlock(cid, bytes, {
			verifyBlocks: this.#verifyBlocks,
			validateHeights: !this.#trusted,
		});

		if (options.cache) {
			this.#cache.put(raw, node);
		}

		return node;
	}

	async #loadChild(cid: CidLink, position: NodePosition, options: LoadOptions): Promise<MSTNode> {
		const node = await this.#load(cid, options);
		validateChildNode(node, position, { trusted: this.#trusted });

		return node;
	}

	// `visit` is called with every node on the way to `key`, or to the null leaf where it would've been
	async #find(key: string, visit: ((node: MSTNode) => void) | null): Promise<CidLink | null> {
		assertMstKey(key);

		let node = await this.#load(this.#root, { cache: true });
		let position = rootPosition(node);

		while (true) {
			visit?.(node);

			const idx = node.lowerBound(key);
			if (node.keys[idx] === key) {
				return node.values[idx]!;
			}

			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return null;
			}

			position = childPosition(node, position, idx);

			try {
				node = await this.#loadChild(subtree, position, { cache: true });
			} catch (err) {
				// partial trees can leave out everything below the key's own layer, as it can't be there. verifiers of
				// exclusion proofs go by key order alone though, so those still have to descend to a null leaf
				if (err instanceof MissingBlockError && visit === null && getKeyHeight(key) > position.height) {
					return null;
				}

				throw err;
			}
		}
	}

	async #walkCovering(key: string, visit: (node: MSTNode) => void): Promise<void> {
		assertMstKey(key);

		let node = await this.#load(this.#root, { cache: true });
		let position = rootPosition(node);

		while (true) {
			visit(node);

			const idx = node.lowerBound(key);
			if (node.keys[idx] === key) {
				// boundary that gets merged when inverting an op on `key`
				await Promise.all([
					this.#walkEdge(node, position, idx, 'right', visit),
					this.#walkEdge(node, position, idx + 1, 'left', visit),
				]);
				return;
			}

			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return;
			}

			position = childPosition(node, position, idx);
			node = await this.#loadChild(subtree, position, { cache: true });
		}
	}

	async #walkEdge(
		parent: MSTNode,
		parentPosition: NodePosition,
		parentIdx: number,
		side: 'left' | 'right',
		visit: (node: MSTNode) => void,
	): Promise<void> {
		let node = parent;
		let position = parentPosition;
		let idx = parentIdx;

		while (true) {
			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return;
			}

			position = childPosition(node, position, idx);
			node = await this.#loadChild(subtree, position, { cache: true });
			idx = side === 'left' ? 0 : node.keys.length;

			visit(node);
		}
	}

	// goes through all nodes in pre-order, reading the children of each node together
	async *#walk(): AsyncGenerator<[node: MSTNode, position: NodePosition]> {
		const root = await this.#load(this.#root, { cache: true });
		let top: WalkFrame | null = { node: root, position: rootPosition(root), below: null };

		while (top !== null) {
			const { node, position }: WalkFrame = top;
			yield [node, position];

			const children = await Promise.all(
				node.subtrees.map(async (cid, idx): Promise<[node: MSTNode, position: NodePosition] | null> => {
					if (cid === null) {
						return null;
					}

					const subtreePosition = childPosition(node, position, idx);
					return [await this.#loadChild(cid, subtreePosition, { cache: false }), subtreePosition];
				}),
			);

			top = top.below;
			for (let i = children.length - 1; i >= 0; i--) {
				const child = children[i]!;
				if (child !== null) {
					top = { node: child[0], position: child[1], below: top };
				}
			}
		}
	}

	// mutations are synchronous, so run them against what has been loaded and start over whenever a node turns
	// out to be missing
	async #mutate(ops: readonly PreparedMstOp[], maxSetHeight: number): Promise<MutationOutcome> {
		// hold on to everything that has been loaded, regardless of the cache size
		const loaded = new CidMap<MSTNode>();
		const pin = (node: MSTNode): void => loaded.set(CID.toLinkBytes(node.cid), node);

		const load = (cid: CidLink): MSTNode => {
			const raw = assertDagCborCid(cid);
			const node = loaded.get(raw) ?? this.#cache.get(raw);
			if (node === undefined) {
				throw new NotLoaded(cid);
			}

			return node;
		};

		let prefetched = false;
		while (true) {
			try {
				return applyPreparedOps({ load }, this.#root, ops, maxSetHeight, { trusted: this.#trusted });
			} catch (err) {
				if (!(err instanceof NotLoaded)) {
					throw err;
				}

				if (prefetched) {
					pin(await this.#load(err.cid, { cache: true }));
					continue;
				}

				prefetched = true;
				await Promise.all(ops.map((op) => this.#prefetch(op, pin)));
			}
		}
	}

	// visits everything that's needed to apply an op, barring malformed trees
	async #prefetch(op: PreparedMstOp, visit: (node: MSTNode) => void): Promise<void> {
		try {
			if (op.action === 'set') {
				await this.#find(op.key, visit);
			} else {
				await this.#walkCovering(op.key, visit);
			}
		} catch (err) {
			// not necessarily a problem, as this can include more than what's needed
			if (!(err instanceof MissingBlockError)) {
				throw err;
			}
		}
	}

	// #endregion
}
