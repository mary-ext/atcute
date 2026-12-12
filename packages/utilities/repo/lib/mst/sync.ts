import type { CidLink } from '@atcute/cid';

import { MissingBlockError } from '../errors.ts';
import { BlockMap, type SyncBlockSource, assertDagCborCid } from '../storage.ts';
import { CidLruCache } from '../utils/lru.ts';

import { TreeDiff } from './diff.ts';
import {
	DEFAULT_CACHE_SIZE,
	EMPTY_SYNC_SOURCE,
	decodeNodeBlock,
	getEmptyBlockMap,
	isSameCidLink,
	prepareBatchOps,
	validateUniformKeyHeights,
} from './internal.ts';
import { assertMstKey, getKeyHeight } from './key.ts';
import { applyPreparedOps } from './mutate.ts';
import { EMPTY_NODE_CID, type MSTNode } from './node.ts';
import { OverlaySyncSource } from './overlay.ts';
import {
	type NodePosition,
	childPosition,
	rootPosition,
	validateNodeBounds,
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

/** synchronous read-only MST handle backed by a {@link SyncBlockSource} */
export class Mst {
	readonly #source: SyncBlockSource;
	readonly #root: CidLink;
	readonly #verifyBlocks: boolean;
	readonly #trusted: boolean;
	readonly #cache: CidLruCache<MSTNode>;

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
		const overlay = OverlaySyncSource.extend(source, getEmptyBlockMap(), EMPTY_NODE_CID);
		return Mst.open(overlay, EMPTY_NODE_CID, options);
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
		return this.#find(key, null);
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
	apply(ops: readonly MstWriteOp[]): MstApplyResult<Mst> {
		if (ops.length === 0) {
			return { root: this.#root, tree: this, newBlocks: new BlockMap(), removedNodes: [] };
		}

		const { sorted, maxSetHeight } = prepareBatchOps(ops);
		const { root, changed, newNodes, newBlocks, removedNodes } = applyPreparedOps(
			{ load: (cid) => this.#load(cid, { cache: true }) },
			this.#root,
			sorted,
			maxSetHeight,
			{ trusted: this.#trusted },
		);

		if (!changed) {
			return { root, tree: this, newBlocks, removedNodes };
		}

		for (const [raw, node] of newNodes.rawEntries()) {
			this.#cache.put(raw, node);
		}

		const source = OverlaySyncSource.extend(this.#source, newBlocks, root);
		const tree = new Mst(source, root, this.#verifyBlocks, this.#trusted, this.#cache);

		return { root, tree, newBlocks, removedNodes };
	}

	/**
	 * iterates over `[key, value]` entries in key order
	 *
	 * @param options range, direction, and limit options
	 * @returns iterator of `[key, value]` pairs
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
	 * @throws {InvalidMstNodeError} if a node is invalid or linked more than once
	 */
	*entries(options?: MstRangeOptions): IterableIterator<[key: string, value: CidLink]> {
		const scan = RangeScan.create(this.#root, options, { trusted: this.#trusted });
		if (scan === null) {
			return;
		}

		// full scans would only displace everything else in the cache
		const cache = !scan.isFullScan;

		while (scan.pending !== null) {
			scan.enter(this.#load(scan.pending, { cache }));

			let entry: [key: string, value: CidLink] | null;
			while ((entry = scan.next()) !== null) {
				yield entry;
			}
		}
	}

	/**
	 * iterates over distinct collections in ascending order (O(log N) per collection)
	 *
	 * @returns iterator of collection names
	 * @throws {MissingBlockError} if a required node block is missing
	 * @throws {BlockMismatchError} if a block does not match its CID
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
	 * @throws {InvalidMstNodeError} if a node is invalid or linked more than once
	 */
	*nodes(): IterableIterator<MSTNode> {
		const root = this.#load(this.#root, { cache: true });
		yield root;

		const stack: { cid: CidLink; position: NodePosition }[] = [];

		const pushChildren = (node: MSTNode, position: NodePosition): void => {
			const subtrees = node.subtrees;
			for (let i = subtrees.length - 1; i >= 0; i--) {
				const cid = subtrees[i]!;
				if (cid !== null) {
					stack.push({ cid, position: childPosition(node, position, i) });
				}
			}
		};

		pushChildren(root, rootPosition(root));

		let next: { cid: CidLink; position: NodePosition } | undefined;
		while ((next = stack.pop()) !== undefined) {
			const node = this.#loadChild(next.cid, next.position, { cache: false });
			yield node;

			pushChildren(node, next.position);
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
		const value = this.#find(key, blocks);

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

		let node = this.#load(this.#root, { cache: true });
		let position = rootPosition(node);

		while (true) {
			blocks.set(node.cid, node.bytes);

			const idx = node.lowerBound(key);
			if (node.keys[idx] === key) {
				// boundary that gets merged when inverting an op on `key`
				this.#collectEdge(node, position, idx, 'right', blocks);
				this.#collectEdge(node, position, idx + 1, 'left', blocks);
				return;
			}

			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return;
			}

			position = childPosition(node, position, idx);
			node = this.#loadChild(subtree, position, { cache: true });
		}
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
	diff(other: Mst): MstDiffResult {
		if (isSameCidLink(this.#root, other.#root)) {
			return { newBlocks: new BlockMap(), removedNodes: [], ops: [] };
		}

		const diff = new TreeDiff(
			{ root: this.#load(this.#root, { cache: true }), trusted: this.#trusted },
			{ root: other.#load(other.#root, { cache: true }), trusted: other.#trusted },
		);

		while (!diff.done) {
			diff.advance(
				diff.base.map(({ cid }) => this.#load(cid, { cache: true })),
				diff.target.map(({ cid }) => other.#load(cid, { cache: true })),
			);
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
	verify(): void {
		const visit = (node: MSTNode, position: NodePosition): void => {
			validateNodeHeight(node, position);
			if (this.#trusted) {
				validateUniformKeyHeights(node);
			}

			const subtrees = node.subtrees;
			for (let i = 0, len = subtrees.length; i < len; i++) {
				const subtree = subtrees[i]!;
				if (subtree !== null) {
					const subtreePosition = childPosition(node, position, i);
					visit(this.#loadChild(subtree, subtreePosition, { cache: false }), subtreePosition);
				}
			}
		};

		const root = this.#load(this.#root, { cache: true });
		visit(root, rootPosition(root));
	}

	// #region internal helpers

	#load(cid: CidLink, options: { cache: boolean }): MSTNode {
		const raw = assertDagCborCid(cid);

		const cached = this.#cache.get(raw);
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

		if (options.cache) {
			this.#cache.put(raw, node);
		}

		return node;
	}

	#loadChild(cid: CidLink, position: NodePosition, options: { cache: boolean }): MSTNode {
		const node = this.#load(cid, options);

		validateNodeBounds(node, position);
		if (!this.#trusted) {
			validateNodeHeight(node, position);
		}

		return node;
	}

	#find(key: string, proof: BlockMap | null): CidLink | null {
		assertMstKey(key);

		let node = this.#load(this.#root, { cache: true });
		let position = rootPosition(node);

		while (true) {
			proof?.set(node.cid, node.bytes);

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
				node = this.#loadChild(subtree, position, { cache: true });
			} catch (err) {
				// partial trees can leave out everything below the key's own layer, as it can't be there. verifiers of
				// exclusion proofs go by key order alone though, so those still have to descend to a null leaf
				if (err instanceof MissingBlockError && proof === null && getKeyHeight(key) > position.height) {
					return null;
				}

				throw err;
			}
		}
	}

	#collectEdge(
		parent: MSTNode,
		parentPosition: NodePosition,
		parentIdx: number,
		side: 'left' | 'right',
		blocks: BlockMap,
	): void {
		let node = parent;
		let position = parentPosition;
		let idx = parentIdx;

		while (true) {
			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				return;
			}

			position = childPosition(node, position, idx);
			node = this.#loadChild(subtree, position, { cache: true });
			idx = side === 'left' ? 0 : node.keys.length;

			blocks.set(node.cid, node.bytes);
		}
	}

	// #endregion
}
