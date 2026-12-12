import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import type { CidLink } from '@atcute/cid';

import { describe, expect, it, vi } from 'vitest';

import {
	BlockMismatchError,
	InvalidMstKeyError,
	InvalidMstNodeError,
	MissingBlockError,
	VisitedCidError,
} from '../errors.ts';
import { type AsyncBlockSource, BlockMap, type SyncBlockSource } from '../storage.ts';

import { AsyncMst } from './async.ts';
import { buildMstFromEntries } from './build.ts';
import { getKeyHeight } from './key.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import { Mst } from './sync.ts';
import type {
	MstApplyResult,
	MstDiffResult,
	MstOptions,
	MstProofResult,
	MstRangeOptions,
	MstWriteOp,
} from './types.ts';

const VALUE_CID: CidLink = {
	$link: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
};

const VALUE_CID_2: CidLink = CID.toCidLink(
	CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ $type: 'com.example.v2' })),
);

/** unified async test harness wrapping either sync `Mst` or `AsyncMst` */
interface TreeHandle {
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

interface TreeFactory {
	name: string;
	empty(blocks?: BlockMap, options?: MstOptions): TreeHandle;
	open(blocks: BlockMap, root: CidLink, options?: MstOptions): TreeHandle;
}

const wrapSync = (mst: Mst): TreeHandle => ({
	get root() {
		return mst.root;
	},
	async get(key) {
		return mst.get(key);
	},
	async set(key, value) {
		return wrapSync(mst.apply([{ action: 'set', key, value }]).tree);
	},
	async delete(key) {
		return wrapSync(mst.apply([{ action: 'delete', key }]).tree);
	},
	async apply(ops) {
		return wrapSync(mst.apply(ops).tree);
	},
	async applyResult(ops) {
		const res = mst.apply(ops);
		return { ...res, tree: wrapSync(res.tree) };
	},
	async entries(options) {
		return Array.from(mst.entries(options));
	},
	async nodes() {
		return Array.from(mst.nodes());
	},
	async proof(key) {
		return mst.proof(key);
	},
	async coveringProof(key) {
		return mst.coveringProof(key);
	},
	async diff(other) {
		if (!(other.raw instanceof Mst)) {
			throw new TypeError(`expected Mst`);
		}
		return mst.diff(other.raw);
	},
	async verify() {
		mst.verify();
	},
	raw: mst,
});

const wrapAsync = (mst: AsyncMst): TreeHandle => ({
	get root() {
		return mst.root;
	},
	get(key) {
		return mst.get(key);
	},
	async set(key, value) {
		return wrapAsync((await mst.apply([{ action: 'set', key, value }])).tree);
	},
	async delete(key) {
		return wrapAsync((await mst.apply([{ action: 'delete', key }])).tree);
	},
	async apply(ops) {
		return wrapAsync((await mst.apply(ops)).tree);
	},
	async applyResult(ops) {
		const res = await mst.apply(ops);
		return { ...res, tree: wrapAsync(res.tree) };
	},
	entries(options) {
		return Array.fromAsync(mst.entries(options));
	},
	nodes() {
		return Array.fromAsync(mst.nodes());
	},
	proof(key) {
		return mst.proof(key);
	},
	coveringProof(key) {
		return mst.coveringProof(key);
	},
	diff(other) {
		if (!(other.raw instanceof AsyncMst)) {
			throw new TypeError(`expected AsyncMst`);
		}
		return mst.diff(other.raw);
	},
	verify() {
		return mst.verify();
	},
	raw: mst,
});

const toAsyncSource = (blocks: BlockMap, withGetMany: boolean): AsyncBlockSource => {
	const source: AsyncBlockSource = {
		async get(cid) {
			return blocks.get(cid);
		},
	};

	if (withGetMany) {
		source.getMany = async (cids) => cids.map((cid) => blocks.get(cid));
	}

	return source;
};

const FACTORIES: TreeFactory[] = [
	{
		name: 'Mst (sync)',
		empty: (blocks, options) => wrapSync(Mst.empty(blocks, options)),
		open: (blocks, root, options) => wrapSync(Mst.open(blocks, root, options)),
	},
	{
		name: 'AsyncMst (getMany)',
		empty: (blocks, options) =>
			wrapAsync(AsyncMst.empty(blocks ? toAsyncSource(blocks, true) : undefined, options)),
		open: (blocks, root, options) => wrapAsync(AsyncMst.open(toAsyncSource(blocks, true), root, options)),
	},
	{
		name: 'AsyncMst (get only)',
		empty: (blocks, options) =>
			wrapAsync(AsyncMst.empty(blocks ? toAsyncSource(blocks, false) : undefined, options)),
		open: (blocks, root, options) => wrapAsync(AsyncMst.open(toAsyncSource(blocks, false), root, options)),
	},
];

const permutations = <T>(items: readonly T[]): T[][] => {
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

const keyAtHeight = (prefix: string, targetHeight: number): string => {
	for (let i = 0; i < 100_000; i++) {
		const key = `${prefix}/${String(i).padStart(5, '0')}`;
		if (getKeyHeight(key) === targetHeight) {
			return key;
		}
	}
	throw new Error(`could not find key at height ${targetHeight}`);
};

const buildDiamondBlocks = (): { blocks: BlockMap; root: CidLink } => {
	// valid-height diamond: height-2 root -> two height-1 children -> both share the same height-0 child
	const blocks = new BlockMap();

	const h0Left = MSTNode.create([keyAtHeight('a.col', 0)], [VALUE_CID], [null, null]);
	const h0Shared = MSTNode.create([keyAtHeight('c.col', 0)], [VALUE_CID], [null, null]);
	const h0Right = MSTNode.create([keyAtHeight('e.col', 0)], [VALUE_CID], [null, null]);

	const h1Left = MSTNode.create([keyAtHeight('b.col', 1)], [VALUE_CID], [h0Left.cid, h0Shared.cid]);
	const h1Right = MSTNode.create([keyAtHeight('d.col', 1)], [VALUE_CID], [h0Shared.cid, h0Right.cid]);
	const root = MSTNode.create([keyAtHeight('c.col', 2)], [VALUE_CID], [h1Left.cid, h1Right.cid]);

	for (const node of [h0Left, h0Shared, h0Right, h1Left, h1Right, root]) {
		blocks.set(node.cid, node.bytes);
	}

	return { blocks, root: root.cid };
};

const buildSharedChainBlocks = (width: number): { blocks: BlockMap; root: CidLink } => {
	// valid-height wide node at height 2 whose entries all point to the same shared keyless height-1 -> height-0 chain
	// place the shared leaf strictly inside (keys[0], keys[1]) so that it's fine the first time, and only fails on the second
	const blocks = new BlockMap();

	const leaf = MSTNode.create([keyAtHeight('com.example.wide.b', 0)], [VALUE_CID], [null, null]);
	const intermediate = MSTNode.create([], [], [leaf.cid]);
	blocks.set(leaf.cid, leaf.bytes);
	blocks.set(intermediate.cid, intermediate.bytes);

	const keys: string[] = [keyAtHeight('com.example.wide.a', 2)];
	for (let i = 0; keys.length < width; i++) {
		const key = `com.example.wide.c/${String(i).padStart(6, '0')}`;
		if (getKeyHeight(key) === 2) {
			keys.push(key);
		}
	}

	const root = MSTNode.create(
		keys,
		keys.map(() => VALUE_CID),
		[null, ...keys.map(() => intermediate.cid)],
	);
	blocks.set(root.cid, root.bytes);

	return { blocks, root: root.cid };
};

const buildRangeTree = async (factory: TreeFactory) => {
	const keys: string[] = [
		'app.bsky.actor.profile/self',
		...Array.from({ length: 30 }, (_, i) => `app.bsky.feed.like/${String(i).padStart(4, '0')}`),
		...Array.from({ length: 40 }, (_, i) => `app.bsky.feed.post/${String(i).padStart(4, '0')}`),
		...Array.from({ length: 15 }, (_, i) => `app.bsky.graph.follow/${String(i).padStart(4, '0')}`),
	];

	const tree = await factory.empty().apply(keys.map((key) => ({ action: 'set', key, value: VALUE_CID })));
	return { tree, keys: keys.toSorted() };
};

describe.each(FACTORIES)('$name', (factory) => {
	// #region AT Protocol interop known maps & edge cases

	describe('AT Protocol interop known maps & edge cases', () => {
		it('computes empty tree root CID', async () => {
			const tree = factory.empty();
			expect(await tree.entries()).toEqual([]);
			expect(tree.root.$link).toBe('bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm');
			await tree.verify();
		});

		it('computes trivial tree root CID', async () => {
			const tree = await factory.empty().set('com.example.record/3jqfcqzm3fo2j', VALUE_CID);

			expect(await tree.entries()).toHaveLength(1);
			expect(tree.root.$link).toBe('bafyreibj4lsc3aqnrvphp5xmrnfoorvru4wynt6lwidqbm2623a6tatzdu');
			expect((await tree.get('com.example.record/3jqfcqzm3fo2j'))?.$link).toBe(VALUE_CID.$link);
			await tree.verify();
		});

		it('computes singlelayer2 tree root CID', async () => {
			const tree = await factory.empty().set('com.example.record/3jqfcqzm3fx2j', VALUE_CID);

			expect(await tree.entries()).toHaveLength(1);
			expect((await tree.nodes())[0]!.height).toBe(2);
			expect(tree.root.$link).toBe('bafyreih7wfei65pxzhauoibu3ls7jgmkju4bspy4t2ha2qdjnzqvoy33ai');
			await tree.verify();
		});

		it('computes simple tree root CID', async () => {
			const tree = await factory.empty().apply([
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fp2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fr2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fs2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3ft2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm4fc2j', value: VALUE_CID },
			]);

			expect(await tree.entries()).toHaveLength(5);
			expect(tree.root.$link).toBe('bafyreicmahysq4n6wfuxo522m6dpiy7z7qzym3dzs756t5n7nfdgccwq7m');
			await tree.verify();
		});

		it('trims top of tree on delete', async () => {
			const l1root = 'bafyreifnqrwbk6ffmyaz5qtujqrzf5qmxf7cbxvgzktl4e3gabuxbtatv4';
			const l0root = 'bafyreie4kjuxbwkhzg2i5dljaswcroeih4dgiqq6pazcmunwt2byd725vi';

			let tree = await factory.empty().apply([
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fn2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fo2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fp2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fs2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3ft2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fu2j', value: VALUE_CID },
			]);

			expect(await tree.entries()).toHaveLength(6);
			expect((await tree.nodes())[0]!.height).toBe(1);
			expect(tree.root.$link).toBe(l1root);

			tree = await tree.delete('com.example.record/3jqfcqzm3fs2j');
			expect(await tree.entries()).toHaveLength(5);
			expect((await tree.nodes())[0]!.height).toBe(0);
			expect(tree.root.$link).toBe(l0root);
			await tree.verify();
		});

		it('handles insertion and deletion that splits/merges two layers down', async () => {
			const l1root = 'bafyreiettyludka6fpgp33stwxfuwhkzlur6chs4d2v4nkmq2j3ogpdjem';
			const l2root = 'bafyreid2x5eqs4w4qxvc5jiwda4cien3gw2q6cshofxwnvv7iucrmfohpm';

			let tree = await factory
				.empty()
				.apply(
					[
						'com.example.record/3jqfcqzm3fo2j',
						'com.example.record/3jqfcqzm3fp2j',
						'com.example.record/3jqfcqzm3fr2j',
						'com.example.record/3jqfcqzm3fs2j',
						'com.example.record/3jqfcqzm3ft2j',
						'com.example.record/3jqfcqzm3fz2j',
						'com.example.record/3jqfcqzm4fc2j',
						'com.example.record/3jqfcqzm4fd2j',
						'com.example.record/3jqfcqzm4ff2j',
						'com.example.record/3jqfcqzm4fg2j',
						'com.example.record/3jqfcqzm4fh2j',
					].map((key) => ({ action: 'set' as const, key, value: VALUE_CID })),
				);

			expect(await tree.entries()).toHaveLength(11);
			expect(tree.root.$link).toBe(l1root);

			tree = await tree.set('com.example.record/3jqfcqzm3fx2j', VALUE_CID);
			expect(await tree.entries()).toHaveLength(12);
			expect(tree.root.$link).toBe(l2root);
			await tree.verify();

			tree = await tree.delete('com.example.record/3jqfcqzm3fx2j');
			expect(await tree.entries()).toHaveLength(11);
			expect(tree.root.$link).toBe(l1root);
			await tree.verify();
		});

		it('handles new layers that are two higher than existing', async () => {
			const l0root = 'bafyreidfcktqnfmykz2ps3dbul35pepleq7kvv526g47xahuz3rqtptmky';
			const l2root = 'bafyreiavxaxdz7o7rbvr3zg2liox2yww46t7g6hkehx4i4h3lwudly7dhy';
			const l2root2 = 'bafyreig4jv3vuajbsybhyvb7gggvpwh2zszwfyttjrj6qwvcsp24h6popu';

			let tree = await factory.empty().apply([
				{ action: 'set', key: 'com.example.record/3jqfcqzm3ft2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fz2j', value: VALUE_CID },
			]);
			expect(tree.root.$link).toBe(l0root);

			tree = await tree.set('com.example.record/3jqfcqzm3fx2j', VALUE_CID);
			expect(tree.root.$link).toBe(l2root);
			await tree.verify();

			tree = await tree.delete('com.example.record/3jqfcqzm3fx2j');
			expect(tree.root.$link).toBe(l0root);

			tree = await tree.apply([
				{ action: 'set', key: 'com.example.record/3jqfcqzm3fx2j', value: VALUE_CID },
				{ action: 'set', key: 'com.example.record/3jqfcqzm4fd2j', value: VALUE_CID },
			]);
			expect(tree.root.$link).toBe(l2root2);
			await tree.verify();

			tree = await tree.delete('com.example.record/3jqfcqzm4fd2j');
			expect(tree.root.$link).toBe(l2root);
			await tree.verify();
		});

		it('is insertion-order independent', async () => {
			const keys = Array.from({ length: 200 }, (_, i) => `app.bsky.feed.post/${String(i).padStart(6, '0')}`);

			const forward = await factory
				.empty()
				.apply(keys.map((key) => ({ action: 'set', key, value: VALUE_CID })));
			const reverse = await factory
				.empty()
				.apply(keys.toReversed().map((key) => ({ action: 'set', key, value: VALUE_CID })));
			const permuted = await factory
				.empty()
				.apply(keys.map((_, i) => ({ action: 'set', key: keys[(i * 73) % keys.length]!, value: VALUE_CID })));

			expect(reverse.root.$link).toBe(forward.root.$link);
			expect(permuted.root.$link).toBe(forward.root.$link);
			await forward.verify();
		});
	});

	// #endregion

	// #region allowable keys

	describe('allowable keys', () => {
		it.each([
			'',
			'asdf',
			'nested/collection/asdf',
			'coll/',
			'/rkey',
			'coll/jalapeñoA',
			'coll/coöperative',
			'coll/abc💩',
			'coll/key$',
			'coll/key%',
			'coll/key(',
			'coll/key)',
			'coll/key+',
			'coll/key=',
			'coll/@handle',
			'coll/any space',
			'coll/#extra',
			'coll/number[3]',
			'coll/dHJ1ZQ==',
			'coll/"quote"',
			`coll/${'a'.repeat(1020)}`,
		])('rejects invalid key %j', async (key) => {
			await expect(factory.empty().set(key, VALUE_CID)).rejects.toThrow(InvalidMstKeyError);
		});

		it.each([
			'coll/3jui7kd54zh2y',
			'coll/self',
			'coll/example.com',
			'com.example/rkey',
			'coll/~1.2-3_',
			'coll/dHJ1ZQ',
			'coll/pre:fix',
			'coll/_',
		])('allows valid key %j', async (key) => {
			const tree = await factory.empty().set(key, VALUE_CID);
			expect((await tree.get(key))?.$link).toBe(VALUE_CID.$link);
		});
	});

	// #endregion

	// #region golden atmst diff & proof vectors

	describe('golden atmst diff and proof vectors', () => {
		const KEYS = ['k/00', 'k/02', 'k/04', 'k/39', 'k/40', 'k/48', 'k/49'] as const;

		const GOLDEN_ROOTS: Record<number, string> = {
			0: 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm',
			1: 'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
			7: 'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
			15: 'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
			42: 'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
			85: 'bafyreigcsrtj7zjqqiogiujm3fls6onxau3i6e7lbkkimn4c73qfeiulyy',
			119: 'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
			127: 'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
		};

		const GOLDEN_TRANSITIONS: Array<{
			name: string;
			a: number;
			b: number;
			created: string[];
			deleted: string[];
			proof: string[];
		}> = [
			{
				name: 'empty -> full 7-key tree (0 -> 127)',
				a: 0,
				b: 127,
				created: [
					'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
					'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
					'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
					'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
				],
				deleted: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
				proof: [
					'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
					'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
					'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
					'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
				],
			},
			{
				name: 'full 7-key tree -> empty (127 -> 0)',
				a: 127,
				b: 0,
				created: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
				deleted: [
					'bafyreicwmqkku3k5bncjyi3dp6go7skudmpacucel2vlobno4mgxgyzjla',
					'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
					'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
					'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe',
				],
				proof: ['bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
			},
			{
				name: 'two-deep split inserting height-2 root (119 -> 127)',
				a: 119,
				b: 127,
				created: [
					'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
					'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
				],
				deleted: [
					'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
					'bafyreicswpe7dzqwm4msdp4eectoto6mzjwdpdsxjzasfmtnongnywjhqq',
				],
				proof: ['bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa'],
			},
			{
				name: 'two-deep merge deleting height-2 root (127 -> 119)',
				a: 127,
				b: 119,
				created: [
					'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
					'bafyreicswpe7dzqwm4msdp4eectoto6mzjwdpdsxjzasfmtnongnywjhqq',
				],
				deleted: [
					'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa',
					'bafyreidaefuo4te5bt6dryb4nwyig3rborrhp74mrg622mfchlaw235h2u',
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreihswqzzn3acbcog6oa75ekawanf3u7gj7efkheljt5p6amj4hbdsu',
				],
				// atmst stops at the root, since the deleted key is taller than it. proofs have to hold up for verifiers
				// that only go by key order, so they include the rest of the path
				proof: [
					'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu',
					'bafyreicswpe7dzqwm4msdp4eectoto6mzjwdpdsxjzasfmtnongnywjhqq',
				],
			},
			{
				name: 'disjoint alternating swap (85 -> 42)',
				a: 85,
				b: 42,
				created: [
					'bafyreia2fbzol3ivp5vgmil372qzbrq6p5lbv347dozj36vwmtm35yzyta',
					'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
					'bafyreicfm3pueddlt4mz5pkcezxdb3ddj5asrtvoqh2yxpb7mkkcxemmqy',
				],
				deleted: ['bafyreigcsrtj7zjqqiogiujm3fls6onxau3i6e7lbkkimn4c73qfeiulyy'],
				proof: [
					'bafyreia2fbzol3ivp5vgmil372qzbrq6p5lbv347dozj36vwmtm35yzyta',
					'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi',
					'bafyreicfm3pueddlt4mz5pkcezxdb3ddj5asrtvoqh2yxpb7mkkcxemmqy',
				],
			},
			{
				name: 'inversion needs extra block beyond created U proof (1 -> 7)',
				a: 1,
				b: 7,
				created: [
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				],
				deleted: [],
				proof: [
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
				],
			},
			{
				name: 'multi-level inversion needs extra block beyond created U proof (1 -> 15)',
				a: 1,
				b: 15,
				created: [
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
				],
				deleted: [],
				proof: [
					'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe',
					'bafyreifc5o2jzxobgxurt74vx5xryqyicjwv4xmnzipahgpxuexa22ixme',
					'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm',
				],
			},
		];

		const buildGoldenTrees = async () => {
			const values = KEYS.map((k) =>
				CID.toCidLink(CID.createSync(0x71, CBOR.encode({ $type: 'mst-test-data', value_for: k }))),
			);

			const trees = new Map<number, TreeHandle>();
			for (const mask of Object.keys(GOLDEN_ROOTS).map(Number)) {
				let tree = factory.empty();
				for (let bit = 0; bit < KEYS.length; bit++) {
					if ((mask >> bit) & 1) {
						tree = await tree.set(KEYS[bit]!, values[bit]!);
					}
				}
				trees.set(mask, tree);
			}

			return { trees };
		};

		it('reproduces exact atmst root CIDs', async () => {
			const { trees } = await buildGoldenTrees();

			for (const [mask, expectedRoot] of Object.entries(GOLDEN_ROOTS)) {
				expect(trees.get(Number(mask))!.root.$link, `tree ${mask}`).toBe(expectedRoot);
			}
		});

		it.each(GOLDEN_TRANSITIONS)('$name', async ({ a, b, created, deleted, proof }) => {
			const { trees } = await buildGoldenTrees();
			const treeA = trees.get(a)!;
			const treeB = trees.get(b)!;

			const diff = await treeA.diff(treeB);
			expect([...diff.newBlocks.cids()].map((c) => c.$link).toSorted()).toEqual(created.toSorted());
			expect(diff.removedNodes.map((c) => c.$link).toSorted()).toEqual(deleted.toSorted());

			// single-key inclusion/exclusion proofs
			const proofCids = new Set<string>();
			for (const op of diff.ops) {
				const res = await treeB.proof(op.key);
				for (const cid of res.blocks.cids()) {
					proofCids.add(cid.$link);
				}

				if (op.action === 'delete') {
					expect(res.value).toBeNull();
				} else {
					expect(res.value?.$link).toBe(op.value.$link);
				}
			}
			expect([...proofCids].toSorted()).toEqual(proof.toSorted());

			// covering proofs must allow inverting ops in forward AND reverse order to reconstruct treeA.root!
			const covering = new BlockMap();
			for (const op of diff.ops) {
				const cov = await treeB.coveringProof(op.key);
				for (const [cid, bytes] of cov.entries()) {
					covering.set(cid, bytes);
				}
			}

			const inverseOps: MstWriteOp[] = diff.ops.map((op) => {
				switch (op.action) {
					case 'create': {
						return { action: 'delete', key: op.key };
					}
					case 'update': {
						return { action: 'set', key: op.key, value: op.prev };
					}
					case 'delete': {
						return { action: 'set', key: op.key, value: op.prev };
					}
				}
			});

			for (const order of [inverseOps, inverseOps.toReversed()]) {
				const inverted = await factory.open(covering, treeB.root).apply(order);
				expect(inverted.root.$link).toBe(treeA.root.$link);
			}
		});
	});

	// #endregion

	// #region Sync v1.1 order-independent covering proof fixtures (all permutations)

	describe('Sync v1.1 covering proof fixtures (all permutations)', () => {
		const COMMIT_PROOF_FIXTURES = [
			{
				comment: 'two deep split',
				leafValue: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
				keys: ['A0/374913', 'B1/986427', 'C0/451630', 'E0/670489', 'F1/085263', 'G0/765327'],
				adds: ['D2/269196'],
				dels: [],
				rootBeforeCommit: 'bafyreicraprx2xwnico4tuqir3ozsxpz46qkcpox3obf5bagicqwurghpy',
				rootAfterCommit: 'bafyreihvay6pazw3dfa47u5d2tn3rd6pa57sr37bo5bqyvjuqc73ib65my',
				blocksInProof: [
					'bafyreieazvzmba35p4phksumwfoklwe5o4ncmo7otud74idcyv4orrbzxi',
					'bafyreie4227qpa4vbtbpnsvuhp322b776vjuhxsidi5hxp2gawumr4m3de',
					'bafyreid44jgimksqqdratyste2moqu6zo4h6co2pknjppfoiplsqxtuxae',
					'bafyreiaerlvitye7fjjwodkshtbqqdsmfsdjtnlz4vs6y4trnddshsmd5a',
					'bafyreihvay6pazw3dfa47u5d2tn3rd6pa57sr37bo5bqyvjuqc73ib65my',
				],
			},
			{
				comment: 'two deep leafless split',
				leafValue: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
				keys: ['A0/374913', 'B0/601692', 'D0/952776', 'E0/670489'],
				adds: ['C2/014073'],
				dels: [],
				rootBeforeCommit: 'bafyreialm5sgf7pijawbschsjpdevid5rss5ip3d4n4w6cc4mhu53sfl4i',
				rootAfterCommit: 'bafyreibxh4iztp5l2yshz3ectg2qjpeyprpw2gogao3pvceowpq3k3thya',
				blocksInProof: [
					'bafyreih7dxytqtcjv3cfia3fi3wxofeip62teqkpynnkxisxqwfchfb4bu',
					'bafyreiaqbymlnvpklmogx75gozjl3y73gva43jbgwcrqu2pp5g5ejou5vm',
					'bafyreicfh3st5ghtnoqyyvznjv4lhfnvl7qsndempx35i4tcmoxakqbgrm',
					'bafyreieyjrrai6igjceyxzkajrxgxz37da2eufb33anvesb4ev6yzztauu',
					'bafyreibxh4iztp5l2yshz3ectg2qjpeyprpw2gogao3pvceowpq3k3thya',
				],
			},
			{
				comment: 'add on edge with neighbor two layers down',
				leafValue: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
				keys: ['A0/374913', 'B2/827649', 'C0/451630'],
				adds: ['D2/269196'],
				dels: [],
				rootBeforeCommit: 'bafyreigc6ay2qwfk7kuevvrczummpd64nknfo4yxpaooknfymzyb7u3ntq',
				rootAfterCommit: 'bafyreign6kxoll35r5f2ske6hjx7vg56aw3jn6r5hcopgrepzafpvohr2a',
				blocksInProof: [
					'bafyreieazvzmba35p4phksumwfoklwe5o4ncmo7otud74idcyv4orrbzxi',
					'bafyreidicvcjgrpm5bmhm3ndh2ysqfhgzk4chwn3m4kuvwkenfusspb4uy',
					'bafyreign6kxoll35r5f2ske6hjx7vg56aw3jn6r5hcopgrepzafpvohr2a',
				],
			},
			{
				comment: 'merge and split in multi-op commit',
				leafValue: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
				keys: ['A0/374913', 'B2/827649', 'D2/269196', 'E0/670489'],
				adds: ['C2/014073'],
				dels: ['B2/827649', 'D2/269196'],
				rootBeforeCommit: 'bafyreiceld4icym4qjmdcn3dfgtxt7t66hdgyhvigessgmkvb56dx6amgi',
				rootAfterCommit: 'bafyreigkalika3taqauapfha556lo36zzcjoiifny5xeru6yis3nxw5ruq',
				blocksInProof: [
					'bafyreid44jgimksqqdratyste2moqu6zo4h6co2pknjppfoiplsqxtuxae',
					'bafyreihytu6onh476trave25zuo63ziebkeong2755sc5nmf55uzdawgt4',
					'bafyreigkalika3taqauapfha556lo36zzcjoiifny5xeru6yis3nxw5ruq',
					'bafyreidnnkrdkcaswbflgtdsxm7nzs7p5f2rdous6wrlupzstuwqu5pfgm',
					'bafyreia2kq243hqq3volwlzkbzzphoeqauk54sc5h7vgogq4ei5fjizxvy',
				],
			},
			{
				comment: 'complex multi-op commit',
				leafValue: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
				keys: ['B0/601692', 'C2/014073', 'D0/952776', 'E2/819540', 'F0/697858', 'H0/131238'],
				adds: ['A2/827942', 'G2/611528'],
				dels: ['C2/014073'],
				rootBeforeCommit: 'bafyreigr3plnts7dax6yokvinbhcqpyicdfgg6npvvyx6okc5jo55slfqi',
				rootAfterCommit: 'bafyreiftrcrbhrwmi37u4egedlg56gk3jeh3tvmqvwgowoifuklfysyx54',
				blocksInProof: [
					'bafyreih62n3gjbzzvlicuggpfydyzrp3ssyx7hdgtltd3sct3ribm3u73e',
					'bafyreihrjhuoynjvgteuefin5vwnqmupyfzvmytdobpstqt3mbawgw5qhm',
					'bafyreibevzst4gzkxo263syohlmq3lpxdvpjhlpyqx2ay3moh43lifydca',
					'bafyreifsdd7dv2neal7zjhyrsvndkaocelqlpgfxwo4utoq2g77klih37e',
					'bafyreid2wwyroodj2lxx2obikac74q77lsn6vqkoetlqqwwnr3criwlcvy',
					'bafyreie55b224oljhykpsxdjq4ajn2ysksud7qm347s6kn2ei6a775faum',
					'bafyreiftrcrbhrwmi37u4egedlg56gk3jeh3tvmqvwgowoifuklfysyx54',
				],
			},
			{
				comment: 'split with earlier leaves on same layer',
				leafValue: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
				keys: [
					'app.bsky.feed.post/3lo3kqqljmfe2',
					'app.bsky.feed.post/3log4547dm6h2',
					'app.bsky.feed.post/3log45inogon2',
					'app.bsky.feed.post/3logaodrh74d2',
					'app.bsky.feed.post/3logteazog2n2',
					'app.bsky.feed.post/3lon5cqsbwrj2',
					'app.bsky.feed.repost/3l6sjhvqonco2',
				],
				adds: ['app.bsky.feed.post/3lon5dzeaihj2'],
				dels: [],
				rootBeforeCommit: 'bafyreigfcsro2up7qi7l3rxdpg7n6gjtteotkmgrrqztl5oy2tf4ncl4ji',
				rootAfterCommit: 'bafyreig33hsjiplaixvmccy65n7rn3in5nsbtcittzx6k3w5wjfhk2sg3a',
				blocksInProof: [
					'bafyreig33hsjiplaixvmccy65n7rn3in5nsbtcittzx6k3w5wjfhk2sg3a',
					'bafyreih2rhjm3apcghihwfojv2em7noqkgt5qyjcnxux7do674m464oc3m',
					'bafyreiajhswkduap4zvqvfhth3skdgckmk2eb5gow7vv3gvj45f4fqwmxm',
				],
			},
		];

		it.each(COMMIT_PROOF_FIXTURES)(
			'$comment',
			async ({ leafValue, keys, adds, dels, rootBeforeCommit, rootAfterCommit, blocksInProof }) => {
				const leaf: CidLink = { $link: leafValue };

				const before = await factory.empty().apply(keys.map((key) => ({ action: 'set', key, value: leaf })));
				expect(before.root.$link).toBe(rootBeforeCommit);

				const after = await before.apply([
					...adds.map((key) => ({ action: 'set' as const, key, value: leaf })),
					...dels.map((key) => ({ action: 'delete' as const, key })),
				]);
				expect(after.root.$link).toBe(rootAfterCommit);

				const proofBlocks = new BlockMap();
				for (const key of [...adds, ...dels]) {
					const cov = await after.coveringProof(key);
					for (const [cid, bytes] of cov.entries()) {
						proofBlocks.set(cid, bytes);
					}
				}

				expect([...proofBlocks.cids()].map((c) => c.$link).toSorted()).toEqual(blocksInProof.toSorted());

				// every permutation of inverse ops must succeed using ONLY proofBlocks
				const inverseOps: MstWriteOp[] = [
					...adds.map((key) => ({ action: 'delete' as const, key })),
					...dels.map((key) => ({ action: 'set' as const, key, value: leaf })),
				];

				for (const perm of permutations(inverseOps)) {
					const inverted = await factory.open(proofBlocks, after.root).apply(perm);
					expect(inverted.root.$link).toBe(rootBeforeCommit);
				}
			},
		);
	});

	// #endregion

	// #region range queries (forward & reverse)

	describe('forward and reverse range queries', () => {
		it('iterates all entries forward and reverse identically to sorted keys', async () => {
			const { tree, keys } = await buildRangeTree(factory);

			const forward = (await tree.entries()).map(([k]) => k);
			const reverse = (await tree.entries({ reverse: true })).map(([k]) => k);

			expect(forward).toEqual(keys);
			expect(reverse).toEqual(keys.toReversed());
		});

		it('filters by prefix, gt/gte/lt/lte, reverse, and limit (listRecords pagination)', async () => {
			const { tree, keys } = await buildRangeTree(factory);
			const posts = keys.filter((k) => k.startsWith('app.bsky.feed.post/'));

			// prefix only
			expect((await tree.entries({ prefix: 'app.bsky.feed.post/' })).map(([k]) => k)).toEqual(posts);
			expect((await tree.entries({ prefix: 'app.bsky.feed.post/', reverse: true })).map(([k]) => k)).toEqual(
				posts.toReversed(),
			);

			// inclusive & exclusive bounds
			const slice = (
				await tree.entries({
					gte: 'app.bsky.feed.post/0010',
					lte: 'app.bsky.feed.post/0015',
				})
			).map(([k]) => k);
			expect(slice).toEqual(posts.slice(10, 16));

			const exclusive = (
				await tree.entries({
					gt: 'app.bsky.feed.post/0010',
					lt: 'app.bsky.feed.post/0015',
					reverse: true,
				})
			).map(([k]) => k);
			expect(exclusive).toEqual(posts.slice(11, 15).toReversed());

			// reverse cursor pagination (default com.atproto.repo.listRecords behavior)
			const collected: string[] = [];
			let cursor: string | undefined;
			while (true) {
				const page = await tree.entries({
					prefix: 'app.bsky.feed.post/',
					lt: cursor,
					reverse: true,
					limit: 7,
				});
				if (page.length === 0) {
					break;
				}
				for (const [k] of page) {
					collected.push(k);
				}
				cursor = page[page.length - 1]![0];
			}
			expect(collected).toEqual(posts.toReversed());

			// empty ranges yield nothing
			expect(await tree.entries({ prefix: 'com.nonexistent/' })).toEqual([]);
			expect(await tree.entries({ gt: 'z/1', lt: 'a/1' })).toEqual([]);
			expect(await tree.entries({ limit: 0 })).toEqual([]);
		});

		it('prunes out-of-range neighbor subtrees on exact gte/lte bounds without reading them', async () => {
			// height-1 root with two keys and missing outer/middle subtrees that must not be read
			const kLeft = keyAtHeight('a.col', 1);
			const kRight = keyAtHeight('c.col', 1);
			const missingCid = CID.toCidLink(CID.createSync(0x71, CBOR.encode({ missing: true })));

			const root = MSTNode.create(
				[kLeft, kRight],
				[VALUE_CID, VALUE_CID],
				[missingCid, missingCid, missingCid],
			);
			const blocks = new BlockMap([[root.cid, root.bytes]]);
			const tree = factory.open(blocks, root.cid);

			// exact match on kLeft: neither subtrees[0] (all < kLeft) nor subtrees[1] (all > kLeft) should be read
			expect((await tree.entries({ gte: kLeft, lte: kLeft })).map(([k]) => k)).toEqual([kLeft]);
			expect((await tree.entries({ gte: kLeft, lte: kLeft, reverse: true })).map(([k]) => k)).toEqual([
				kLeft,
			]);

			// exact match on kRight: neither subtrees[1] nor subtrees[2] should be read
			expect((await tree.entries({ gte: kRight, lte: kRight })).map(([k]) => k)).toEqual([kRight]);
			expect((await tree.entries({ gte: kRight, lte: kRight, reverse: true })).map(([k]) => k)).toEqual([
				kRight,
			]);
		});

		it('stops absent get() at key height without reading lower subtrees, while proof() still descends', async () => {
			// height-1 root with a missing child below it; an absent height-1 key cannot live in the child
			const kLeft = keyAtHeight('a.col', 1);
			const kAbsent = keyAtHeight('b.col', 1);
			const kRight = keyAtHeight('c.col', 1);
			const missingCid = CID.toCidLink(CID.createSync(0x71, CBOR.encode({ missingChild: true })));

			const root = MSTNode.create([kLeft, kRight], [VALUE_CID, VALUE_CID], [null, missingCid, null]);
			const blocks = new BlockMap([[root.cid, root.bytes]]);
			const tree = factory.open(blocks, root.cid);

			// get() short-circuits at height 1 without loading missingCid
			expect(await tree.get(kAbsent)).toBeNull();
			// proof() still attempts to descend into the missing child for key-order exclusion proofs
			await expect(tree.proof(kAbsent)).rejects.toThrow();
		});

		it('preserves warm cached paths across full scans', async () => {
			const ops = Array.from({ length: 120 }, (_, i) => ({
				action: 'set' as const,
				key: `app.bsky.feed.post/${String(i).padStart(4, '0')}`,
				value: VALUE_CID,
			}));
			const built = buildMstFromEntries(ops.map((o) => [o.key, o.value] as const));
			const getSpy = vi.spyOn(built.blocks, 'get');

			const tree = factory.open(built.blocks, built.root, { cacheSize: 6 });

			// warm one key's path into the cache
			expect((await tree.get(ops[0]!.key))!.$link).toBe(VALUE_CID.$link);

			// full unbounded forward and reverse scans must not evict the warm cached path
			expect(await tree.entries()).toHaveLength(120);
			expect(await tree.entries({ reverse: true })).toHaveLength(120);

			// lookups after scans still hit warm cached nodes
			getSpy.mockClear();
			expect((await tree.get(ops[0]!.key))!.$link).toBe(VALUE_CID.$link);
			expect(getSpy).not.toHaveBeenCalled();
		});
	});

	// #endregion

	// #region immutability, staged lifecycle, and updates

	describe('immutability, apply outputs, and updates', () => {
		it('does not mutate parent handles or underlying storage, and returns exact newBlocks/removedNodes', async () => {
			const persisted = new BlockMap();
			const t0 = factory.empty(persisted);
			const r1 = await t0.applyResult([{ action: 'set', key: 'app.bsky.feed.post/0001', value: VALUE_CID }]);
			const r2 = await r1.tree.applyResult([
				{ action: 'set', key: 'app.bsky.feed.post/0001', value: VALUE_CID_2 },
			]);
			const r3 = await r2.tree.applyResult([
				{ action: 'set', key: 'app.bsky.feed.post/0002', value: VALUE_CID },
			]);
			const t1 = r1.tree;
			const t2 = r2.tree;
			const t3 = r3.tree;

			// no-op set and delete return identical handle and empty diff outputs
			const noopSet = await t3.applyResult([
				{ action: 'set', key: 'app.bsky.feed.post/0002', value: VALUE_CID },
			]);
			expect(noopSet.tree.raw).toBe(t3.raw);
			expect(noopSet.newBlocks.size).toBe(0);
			expect(noopSet.removedNodes).toEqual([]);

			const noopDel = await t3.applyResult([{ action: 'delete', key: 'app.bsky.feed.post/9999' }]);
			expect(noopDel.tree.raw).toBe(t3.raw);
			expect(noopDel.newBlocks.size).toBe(0);
			expect(noopDel.removedNodes).toEqual([]);

			// parent handles remain unchanged
			expect(await t0.entries()).toEqual([]);
			expect((await t1.get('app.bsky.feed.post/0001'))?.$link).toBe(VALUE_CID.$link);
			expect((await t2.get('app.bsky.feed.post/0001'))?.$link).toBe(VALUE_CID_2.$link);
			expect(persisted.size).toBe(0);

			// diff from t0 -> t3 excludes transient t1/t2 intermediate blocks
			const diff = await t0.diff(t3);
			expect(diff.ops).toEqual([
				{ action: 'create', key: 'app.bsky.feed.post/0001', value: VALUE_CID_2 },
				{ action: 'create', key: 'app.bsky.feed.post/0002', value: VALUE_CID },
			]);

			// persist diff.newBlocks into storage and open a clean handle directly over persisted storage
			for (const [cid, bytes] of diff.newBlocks.entries()) {
				persisted.set(cid, bytes);
			}

			const clean = factory.open(persisted, t3.root);
			expect((await clean.get('app.bsky.feed.post/0001'))?.$link).toBe(VALUE_CID_2.$link);
			expect((await clean.get('app.bsky.feed.post/0002'))?.$link).toBe(VALUE_CID.$link);
			await clean.verify();

			// diff of update reports update op cleanly
			const t4 = await clean.set('app.bsky.feed.post/0002', VALUE_CID_2);
			const updateDiff = await clean.diff(t4);
			expect(updateDiff.ops).toHaveLength(1);
			expect(updateDiff.ops[0]).toMatchObject({
				action: 'update',
				key: 'app.bsky.feed.post/0002',
			});
			const updateOp = updateDiff.ops[0]!;
			expect(updateOp.action === 'update' && updateOp.prev.$link).toBe(VALUE_CID.$link);
			expect(updateOp.action === 'update' && updateOp.value.$link).toBe(VALUE_CID_2.$link);
		});

		it('matches sequential single-op apply and exact diff outputs across randomized multi-round batches', async () => {
			// deterministic PRNG so failures are reproducible
			let state = 0x5eed1234;
			const nextRand = (): number => {
				state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
				return state;
			};

			const keyPool = Array.from(
				{ length: 180 },
				(_, i) => `app.bsky.feed.post/${String(i).padStart(4, '0')}`,
			);

			let seqTree = factory.empty();
			let batchTree = factory.empty();

			const emptyNoop = await batchTree.apply([
				{ action: 'delete', key: keyPool[0]! },
				{ action: 'delete', key: keyPool[1]! },
			]);
			expect(emptyNoop.raw).toBe(batchTree.raw);

			for (let round = 0; round < 20; round++) {
				const ops: MstWriteOp[] = [];
				const batchSize = 5 + (nextRand() % 35);

				for (let j = 0; j < batchSize; j++) {
					const key = keyPool[nextRand() % keyPool.length]!;
					const roll = nextRand() % 3;
					if (roll === 0) {
						ops.push({ action: 'delete', key });
					} else {
						ops.push({ action: 'set', key, value: roll === 1 ? VALUE_CID : VALUE_CID_2 });
					}
				}

				for (const op of ops) {
					seqTree = op.action === 'set' ? await seqTree.set(op.key, op.value) : await seqTree.delete(op.key);
				}

				const res = await batchTree.applyResult(ops);
				const expectedDiff = await batchTree.diff(res.tree);

				expect(res.root.$link).toBe(seqTree.root.$link);
				expect(Array.from(res.newBlocks.cids(), (c) => c.$link).toSorted()).toEqual(
					Array.from(expectedDiff.newBlocks.cids(), (c) => c.$link).toSorted(),
				);
				expect(res.removedNodes.map((c) => c.$link).toSorted()).toEqual(
					expectedDiff.removedNodes.map((c) => c.$link).toSorted(),
				);

				batchTree = res.tree;
				await batchTree.verify();
			}

			const present = await batchTree.entries();
			const noopOps: MstWriteOp[] = [
				...present.slice(0, 5).map(([key, value]) => ({ action: 'set' as const, key, value })),
				{ action: 'delete', key: 'app.bsky.feed.post/nonexistent1' },
				{ action: 'delete', key: 'app.bsky.feed.post/nonexistent2' },
			];
			const unchanged = await batchTree.apply(noopOps);
			expect(unchanged.raw).toBe(batchTree.raw);

			const clearedRes = await batchTree.applyResult(
				present.map(([key]) => ({ action: 'delete' as const, key })),
			);
			const clearedDiff = await batchTree.diff(clearedRes.tree);
			expect(clearedRes.root.$link).toBe(EMPTY_NODE_CID.$link);
			expect(Array.from(clearedRes.newBlocks.cids(), (c) => c.$link).toSorted()).toEqual(
				Array.from(clearedDiff.newBlocks.cids(), (c) => c.$link).toSorted(),
			);
			expect(clearedRes.removedNodes.map((c) => c.$link).toSorted()).toEqual(
				clearedDiff.removedNodes.map((c) => c.$link).toSorted(),
			);
		});

		it('does not fetch unreferenced subtrees on partial stores with nonexistent deletes or one-sided merges', async () => {
			const kLeft = keyAtHeight('a.col', 1);
			const kMidAbsent = keyAtHeight('b.col', 1);
			const kRight = keyAtHeight('c.col', 1);
			const missingCid1 = CID.toCidLink(CID.createSync(0x71, CBOR.encode({ missing: 1 })));
			const missingCid2 = CID.toCidLink(CID.createSync(0x71, CBOR.encode({ missing: 2 })));

			// root has [kLeft, kRight] with subtrees [missingCid1, missingCid2, null]:
			// - deleting nonexistent kMidAbsent (height 1) must not touch missingCid2
			// - deleting kRight (height 1) is a one-sided merge(missingCid2, null) and must not load missingCid2
			const root = MSTNode.create([kLeft, kRight], [VALUE_CID, VALUE_CID], [missingCid1, missingCid2, null]);
			const blocks = new BlockMap([[root.cid, root.bytes]]);
			const tree = factory.open(blocks, root.cid, { cacheSize: 0 });

			const updated = await tree.apply([
				{ action: 'delete', key: kMidAbsent },
				{ action: 'delete', key: kRight },
			]);

			const expected = MSTNode.create([kLeft], [VALUE_CID], [missingCid1, missingCid2]);
			expect(updated.root.$link).toBe(expected.cid.$link);
		});
	});

	// #endregion

	// #region adversarial & structural validation

	describe('DAG rejection, cross-node bounds, and block verification', () => {
		it.each([
			{ name: 'diamond', build: buildDiamondBlocks, trusted: false },
			{ name: 'diamond', build: buildDiamondBlocks, trusted: true },
			{ name: 'shared keyless chain', build: () => buildSharedChainBlocks(20), trusted: false },
			{ name: 'shared keyless chain', build: () => buildSharedChainBlocks(20), trusted: true },
		])('rejects nodes linked more than once in full traversals ($name, trusted=$trusted)', async (dag) => {
			const { blocks, root } = dag.build();
			const tree = factory.open(blocks, root, { trusted: dag.trusted });
			const empty = factory.empty(blocks);

			await expect(tree.entries()).rejects.toThrow(InvalidMstNodeError);
			await expect(tree.entries({ reverse: true })).rejects.toThrow(InvalidMstNodeError);
			await expect(tree.entries({ gte: 'a', lt: 'z' })).rejects.toThrow(InvalidMstNodeError);
			await expect(tree.nodes()).rejects.toThrow(InvalidMstNodeError);
			await expect(tree.verify()).rejects.toThrow(InvalidMstNodeError);
			await expect(empty.diff(tree)).rejects.toThrow(InvalidMstNodeError);
			await expect(tree.diff(empty)).rejects.toThrow(InvalidMstNodeError);
		});

		it('rejects diffs where a node shared by both trees is linked more than once', async () => {
			const leaf = MSTNode.create([keyAtHeight('a.col', 0)], [VALUE_CID], [null, null]);
			const root = MSTNode.create([keyAtHeight('b.col', 1)], [VALUE_CID], [leaf.cid, leaf.cid]);
			const blocks = new BlockMap([
				[leaf.cid, leaf.bytes],
				[root.cid, root.bytes],
			]);

			const valid = factory.open(blocks, leaf.cid);
			const malformed = factory.open(blocks, root.cid);

			await expect(valid.diff(malformed)).rejects.toThrow(VisitedCidError);
			await expect(malformed.diff(valid)).rejects.toThrow(VisitedCidError);
		});

		it('rejects cross-node key bound violations and empty non-root children', async () => {
			const kMid = keyAtHeight('b.col', 1);
			const kOutOfBounds = keyAtHeight('c.col', 0); // > kMid, invalid in left subtree!

			const badChild = MSTNode.create([kOutOfBounds], [VALUE_CID], [null, null]);
			const rootNode = MSTNode.create([kMid], [VALUE_CID], [badChild.cid, null]);

			const blocks = new BlockMap([
				[rootNode.cid, rootNode.bytes],
				[badChild.cid, badChild.bytes],
			]);

			const untrusted = factory.open(blocks, rootNode.cid);
			await expect(untrusted.get('a.col/00000')).rejects.toThrow(InvalidMstNodeError);
			await expect(untrusted.proof('a.col/00000')).rejects.toThrow(InvalidMstNodeError);
			await expect(untrusted.entries()).rejects.toThrow(InvalidMstNodeError);
			await expect(untrusted.verify()).rejects.toThrow(InvalidMstNodeError);

			// verify() rejects even when opened with trusted: true
			const trusted = factory.open(blocks, rootNode.cid, { trusted: true });
			await expect(trusted.verify()).rejects.toThrow(InvalidMstNodeError);

			// empty non-root child rejected
			const rootWithEmptyChild = MSTNode.create([kMid], [VALUE_CID], [EMPTY_NODE_CID, null]);
			const blocks2 = new BlockMap([
				[rootWithEmptyChild.cid, rootWithEmptyChild.bytes],
				[EMPTY_NODE_CID, MSTNode.empty().bytes],
			]);
			await expect(factory.open(blocks2, rootWithEmptyChild.cid).verify()).rejects.toThrow(
				InvalidMstNodeError,
			);
		});

		it.each([{ trusted: false }, { trusted: true }])(
			'rejects mutations that go through a subtree with keys out of bounds (trusted=$trusted)',
			async ({ trusted }) => {
				const kMid = keyAtHeight('b.col', 1);
				const badLeft = MSTNode.create([keyAtHeight('c.col', 0)], [VALUE_CID], [null, null]);
				const right = MSTNode.create([keyAtHeight('d.col', 0)], [VALUE_CID], [null, null]);
				const root = MSTNode.create([kMid], [VALUE_CID], [badLeft.cid, right.cid]);

				const blocks = new BlockMap([
					[badLeft.cid, badLeft.bytes],
					[right.cid, right.bytes],
					[root.cid, root.bytes],
				]);
				const tree = factory.open(blocks, root.cid, { trusted });

				// merges both subtrees
				await expect(tree.delete(kMid)).rejects.toThrow(/violates upper bound/);
				// splits the left one
				await expect(tree.set(keyAtHeight('a.col', 1), VALUE_CID)).rejects.toThrow(/violates upper bound/);
				// adds to the left one
				await expect(tree.set(keyAtHeight('a.col', 0), VALUE_CID)).rejects.toThrow(/violates upper bound/);

				// not affected by it
				const key = keyAtHeight('e.col', 0);
				expect((await (await tree.set(key, VALUE_CID)).get(key))?.$link).toBe(VALUE_CID.$link);
			},
		);

		it('rejects tampered block bytes when verifyBlocks is enabled and throws MissingBlockError when absent', async () => {
			const node = MSTNode.create(['app.bsky.feed.post/aaaa'], [VALUE_CID], [null, null]);
			const tampered = new BlockMap([[node.cid, MSTNode.empty().bytes]]);

			await expect(factory.open(tampered, node.cid).get('app.bsky.feed.post/aaaa')).rejects.toThrow(
				BlockMismatchError,
			);

			// skipping verification allows reading under mismatched CID
			expect(await factory.open(tampered, node.cid, { verifyBlocks: false }).entries()).toEqual([]);

			// missing block throws MissingBlockError
			await expect(factory.open(new BlockMap(), node.cid).get('app.bsky.feed.post/aaaa')).rejects.toThrow(
				MissingBlockError,
			);
		});
	});

	// #endregion
});

describe('AsyncMst getMany batching', () => {
	it('uses getMany to batch sibling reads in verify, coveringProof, and merge', async () => {
		const persisted = new BlockMap();
		const built = Mst.empty().apply(
			['A0/374913', 'B1/986427', 'C0/451630', 'D2/269196', 'E0/670489', 'F1/085263', 'G0/765327'].map(
				(key) => ({ action: 'set', key, value: VALUE_CID }),
			),
		);

		for (const [cid, bytes] of built.newBlocks.entries()) {
			persisted.set(cid, bytes);
		}

		const getMany = vi.fn(async (cids: readonly CidLink[]) => cids.map((cid) => persisted.get(cid)));
		const source: AsyncBlockSource = {
			async get(cid) {
				return persisted.get(cid);
			},
			getMany,
		};

		// cold cache verify batches child subtrees
		await AsyncMst.open(source, built.root).verify();
		expect(getMany).toHaveBeenCalled();

		// cold cache coveringProof on height-2 root batches left + right children
		getMany.mockClear();
		const cov = await AsyncMst.open(source, built.root).coveringProof('D2/269196');
		expect(cov.size).toBe(5);
		expect(getMany).toHaveBeenCalled();

		// cold cache delete on height-2 root batches merge siblings
		getMany.mockClear();
		const afterDel = await AsyncMst.open(source, built.root).apply([{ action: 'delete', key: 'D2/269196' }]);
		expect(afterDel.root.$link).toBe('bafyreicraprx2xwnico4tuqir3ozsxpz46qkcpox3obf5bagicqwurghpy');
		expect(getMany).toHaveBeenCalled();
	});
});

// ensure SyncBlockSource minimal interface compiles cleanly with Mst.open
describe('SyncBlockSource ergonomics', () => {
	it('accepts a minimal single-method SyncBlockSource object', () => {
		const store = new Map<string, Uint8Array>();
		const built = Mst.empty().apply([{ action: 'set', key: 'app.bsky.feed.post/aaaa', value: VALUE_CID }]);
		for (const [cid, bytes] of built.newBlocks.entries()) {
			store.set(cid.$link, bytes);
		}

		const source: SyncBlockSource = {
			get(cid) {
				return store.get(cid.$link) ?? null;
			},
		};

		const tree = Mst.open(source, built.root, { verifyBlocks: false });
		expect(tree.get('app.bsky.feed.post/aaaa')?.$link).toBe(VALUE_CID.$link);
	});

	it('compacts chained unpersisted apply() overlays while keeping earlier handles intact', async () => {
		let syncTree = Mst.empty(undefined, { cacheSize: 1 });
		let asyncTree = AsyncMst.empty(undefined, { cacheSize: 1 });

		const syncSnapshots: { tree: Mst; count: number }[] = [];
		const asyncSnapshots: { tree: AsyncMst; count: number }[] = [];

		for (let i = 0; i < 40; i++) {
			const key = `app.bsky.feed.post/k${String(i).padStart(4, '0')}`;
			const value = i % 2 === 0 ? VALUE_CID : VALUE_CID_2;
			syncTree = syncTree.apply([{ action: 'set', key, value }]).tree;
			asyncTree = (await asyncTree.apply([{ action: 'set', key, value }])).tree;

			if (i === 9 || i === 24) {
				syncSnapshots.push({ tree: syncTree, count: i + 1 });
				asyncSnapshots.push({ tree: asyncTree, count: i + 1 });
			}
		}

		// delete half the keys in chained single-op applies
		for (let i = 0; i < 20; i++) {
			const key = `app.bsky.feed.post/k${String(i).padStart(4, '0')}`;
			syncTree = syncTree.apply([{ action: 'delete', key }]).tree;
			asyncTree = (await asyncTree.apply([{ action: 'delete', key }])).tree;
		}

		syncTree.verify();
		await asyncTree.verify();

		expect(Array.from(syncTree.entries())).toHaveLength(20);
		expect(await Array.fromAsync(asyncTree.entries())).toHaveLength(20);
		expect(asyncTree.root.$link).toBe(syncTree.root.$link);

		// earlier handles remain readable and diffable against the latest tree
		for (const snap of syncSnapshots) {
			snap.tree.verify();
			expect(Array.from(snap.tree.entries())).toHaveLength(snap.count);
			expect(snap.tree.diff(syncTree).ops.length).toBeGreaterThan(0);
		}
		for (const snap of asyncSnapshots) {
			await snap.tree.verify();
			expect(await Array.fromAsync(snap.tree.entries())).toHaveLength(snap.count);
			expect((await snap.tree.diff(asyncTree)).ops.length).toBeGreaterThan(0);
		}
	});
});

describe('collections()', () => {
	it('lists distinct collections in ascending order for sync and async MSTs', async () => {
		// empty tree yields nothing
		expect(Array.from(Mst.empty().collections())).toEqual([]);
		expect(await Array.fromAsync(AsyncMst.empty().collections())).toEqual([]);

		// include prefix-overlapping collections exercising ASCII ordering around '/' (0x2f):
		// '-' (0x2d) < '.' (0x2e) < '/' (0x2f) < '0' (0x30) < 'a' (0x61)
		const expectedCollections = [
			'a.b-c',
			'a.b.c',
			'a.b',
			'a.b0',
			'a.ba',
			'app.bsky.actor.profile',
			'app.bsky.feed.like',
			'app.bsky.feed.post',
		];

		const entries: [string, CidLink][] = [];
		for (const col of expectedCollections) {
			for (let i = 0; i < 25; i++) {
				entries.push([`${col}/k${String(i).padStart(3, '0')}`, VALUE_CID]);
			}
		}
		entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

		const built = buildMstFromEntries(entries);
		let syncReads = 0;
		const countingSync: SyncBlockSource = {
			get(cid) {
				syncReads++;
				return built.blocks.get(cid);
			},
		};
		const countingAsync: AsyncBlockSource = {
			async get(cid) {
				return built.blocks.get(cid);
			},
		};

		const syncTree = Mst.open(countingSync, built.root);
		const asyncTree = AsyncMst.open(countingAsync, built.root);

		expect(Array.from(syncTree.collections())).toEqual(expectedCollections);
		expect(await Array.fromAsync(asyncTree.collections())).toEqual(expectedCollections);
		// should visit far fewer nodes than the full tree (200 entries)
		expect(syncReads).toBeLessThan(built.blocks.size);
	});
});
