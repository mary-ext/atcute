import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import type { CidLink } from '@atcute/cid';

import { AsyncMst } from '../mst/async.ts';
import { getKeyHeight } from '../mst/key.ts';
import { MSTNode } from '../mst/node.ts';
import { Mst } from '../mst/sync.ts';
import type {
	MstApplyResult,
	MstDiffResult,
	MstOptions,
	MstProofResult,
	MstRangeOptions,
	MstWriteOp,
} from '../mst/types.ts';
import { type AsyncBlockSource, BlockMap } from '../storage.ts';

export const VALUE_CID: CidLink = {
	$link: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
};

export const VALUE_CID_2: CidLink = CID.toCidLink(
	CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ $type: 'com.example.v2' })),
);

/** unified async test harness wrapping either sync `Mst` or `AsyncMst` */
export interface TreeHandle {
	readonly root: CidLink;
	get(key: string): Promise<CidLink | null>;
	set(key: string, value: CidLink): Promise<TreeHandle>;
	delete(key: string): Promise<TreeHandle>;
	apply(ops: readonly MstWriteOp[]): Promise<TreeHandle>;
	applyResult(ops: readonly MstWriteOp[]): Promise<MstApplyResult<TreeHandle>>;
	entries(options?: MstRangeOptions): Promise<[string, CidLink][]>;
	nodes(): Promise<MSTNode[]>;
	proof(key: string): Promise<MstProofResult>;
	coveringProof(key: string): Promise<BlockMap>;
	diff(other: TreeHandle): Promise<MstDiffResult>;
	verify(): Promise<void>;
	readonly raw: Mst | AsyncMst;
}

export interface TreeFactory {
	name: string;
	empty(blocks?: BlockMap, options?: MstOptions): TreeHandle;
	open(blocks: BlockMap, root: CidLink, options?: MstOptions): TreeHandle;
}

const wrap = (mst: Mst | AsyncMst): TreeHandle => ({
	get root() {
		return mst.root;
	},
	async get(key) {
		return mst.get(key);
	},
	set(key, value) {
		return this.apply([{ action: 'set', key, value }]);
	},
	delete(key) {
		return this.apply([{ action: 'delete', key }]);
	},
	async apply(ops) {
		return (await this.applyResult(ops)).tree;
	},
	async applyResult(ops) {
		const res = await mst.apply(ops);
		return { ...res, tree: wrap(res.tree) };
	},
	async entries(options) {
		return Array.fromAsync(mst.entries(options));
	},
	async nodes() {
		return Array.fromAsync(mst.nodes());
	},
	async proof(key) {
		return mst.proof(key);
	},
	async coveringProof(key) {
		return mst.coveringProof(key);
	},
	async diff(other) {
		if (mst instanceof Mst && other.raw instanceof Mst) {
			return mst.diff(other.raw);
		}
		if (mst instanceof AsyncMst && other.raw instanceof AsyncMst) {
			return mst.diff(other.raw);
		}

		throw new TypeError(`expected both trees to be of the same kind`);
	},
	async verify() {
		await mst.verify();
	},
	raw: mst,
});

const toGetOnlySource = (blocks: BlockMap): AsyncBlockSource => ({
	async get(cid) {
		return blocks.get(cid);
	},
});

/** wraps a block map into an async source which supports batched reads */
export const toAsyncSource = (blocks: BlockMap): Required<AsyncBlockSource> => ({
	...toGetOnlySource(blocks),
	async getMany(cids) {
		return cids.map((cid) => blocks.get(cid));
	},
});

export const FACTORIES: TreeFactory[] = [
	{
		name: 'Mst (sync)',
		empty: (blocks, options) => wrap(Mst.empty(blocks, options)),
		open: (blocks, root, options) => wrap(Mst.open(blocks, root, options)),
	},
	{
		name: 'AsyncMst (getMany)',
		empty: (blocks, options) => wrap(AsyncMst.empty(blocks ? toAsyncSource(blocks) : undefined, options)),
		open: (blocks, root, options) => wrap(AsyncMst.open(toAsyncSource(blocks), root, options)),
	},
	{
		name: 'AsyncMst (get only)',
		empty: (blocks, options) => wrap(AsyncMst.empty(blocks ? toGetOnlySource(blocks) : undefined, options)),
		open: (blocks, root, options) => wrap(AsyncMst.open(toGetOnlySource(blocks), root, options)),
	},
];

export const permutations = <T>(items: readonly T[]): T[][] => {
	if (items.length <= 1) {
		return [items.slice()];
	}

	const result: T[][] = [];
	for (let i = 0; i < items.length; i++) {
		const head = items[i]!;
		const rest = items.toSpliced(i, 1);
		for (const perm of permutations(rest)) {
			result.push([head, ...perm]);
		}
	}
	return result;
};

export const keyAtHeight = (prefix: string, targetHeight: number): string => {
	for (let i = 0; i < 100_000; i++) {
		const key = `${prefix}/${String(i).padStart(5, '0')}`;
		if (getKeyHeight(key) === targetHeight) {
			return key;
		}
	}
	throw new Error(`could not find key at height ${targetHeight}`);
};

export const buildDiamondBlocks = (value: CidLink): { blocks: BlockMap; root: CidLink } => {
	// valid-height diamond: height-2 root -> two height-1 children -> both share the same height-0 child
	const blocks = new BlockMap();

	const h0Left = MSTNode.create([keyAtHeight('a.col', 0)], [value], [null, null]);
	const h0Shared = MSTNode.create([keyAtHeight('c.col', 0)], [value], [null, null]);
	const h0Right = MSTNode.create([keyAtHeight('e.col', 0)], [value], [null, null]);

	const h1Left = MSTNode.create([keyAtHeight('b.col', 1)], [value], [h0Left.cid, h0Shared.cid]);
	const h1Right = MSTNode.create([keyAtHeight('d.col', 1)], [value], [h0Shared.cid, h0Right.cid]);
	const root = MSTNode.create([keyAtHeight('c.col', 2)], [value], [h1Left.cid, h1Right.cid]);

	for (const node of [h0Left, h0Shared, h0Right, h1Left, h1Right, root]) {
		blocks.set(node.cid, node.bytes);
	}

	return { blocks, root: root.cid };
};

export const buildSharedChainBlocks = (value: CidLink): { blocks: BlockMap; root: CidLink } => {
	// valid-height wide node at height 2 whose entries all point to the same shared keyless height-1 -> height-0 chain
	// place the shared leaf strictly inside (keys[0], keys[1]) so that it's fine the first time, and only fails on the second
	const blocks = new BlockMap();

	const leaf = MSTNode.create([keyAtHeight('com.example.wide.b', 0)], [value], [null, null]);
	const intermediate = MSTNode.create([], [], [leaf.cid]);
	blocks.set(leaf.cid, leaf.bytes);
	blocks.set(intermediate.cid, intermediate.bytes);

	const keys: string[] = [keyAtHeight('com.example.wide.a', 2)];
	for (let i = 0; keys.length < 20; i++) {
		const key = `com.example.wide.c/${String(i).padStart(6, '0')}`;
		if (getKeyHeight(key) === 2) {
			keys.push(key);
		}
	}

	const root = MSTNode.create(
		keys,
		keys.map(() => value),
		[null, ...keys.map(() => intermediate.cid)],
	);
	blocks.set(root.cid, root.bytes);

	return { blocks, root: root.cid };
};
