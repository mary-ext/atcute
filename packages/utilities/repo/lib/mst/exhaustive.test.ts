import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import type { CidLink } from '@atcute/cid';

import { beforeAll, describe, expect, it } from 'vitest';

import { FACTORIES, type TreeHandle } from '../_test-util/mst.ts';
import { BlockMap } from '../storage.ts';

import { Mst } from './sync.ts';
import type { MstWriteOp, RecordDelta } from './types.ts';

// these keys span three heights, so that their subsets cover splits, merges, and keyless nodes. comparing the
// trees made out of every subset is the approach taken by https://github.com/DavidBuchanan314/atmst
const KEYS = ['k/00', 'k/02', 'k/04', 'k/39', 'k/40', 'k/48', 'k/49'];
const VALUES: CidLink[] = KEYS.map((key) => {
	return CID.toCidLink(
		CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ $type: 'mst-test-data', value_for: key })),
	);
});

const TREE_COUNT = 1 << KEYS.length;

/** roots computed by atmst, by the bitmask of the keys in the tree */
const REFERENCE_ROOTS: [mask: number, root: string][] = [
	[0, 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm'],
	[1, 'bafyreihvrp2soumle5anatn6n5lqmsdbkgxp2dp3zvimwonojupjabvzwe'],
	[7, 'bafyreif5lj2axnoe2hlmch5mwlnm7vyx4qvplq7vcdlcxicqnax52lvwwe'],
	[15, 'bafyreifdtnnrjoj5ocd2m2dpgjbnfrie4t2fusxijq2yztkfzsmhbzr7rm'],
	[42, 'bafyreibio7zp4x3cxruhfjlxdfpfcp5inh3pn4dq6lb5d7pd373a55xmpi'],
	[85, 'bafyreigcsrtj7zjqqiogiujm3fls6onxau3i6e7lbkkimn4c73qfeiulyy'],
	[119, 'bafyreicchipcwuquep7o662szctmrkzdgn42q5mgvunc3hmgqtgvnwjqiu'],
	[127, 'bafyreicx2f37l4kigqlwmxduo66gt72q27svyxht3nnocktfrsf5ykgbwa'],
];

interface Subset {
	mask: number;
	tree: TreeHandle;
	nodes: Set<string>;
}

const has = (mask: number, index: number): boolean => ((mask >> index) & 1) === 1;

const join = (cids: Iterable<string>): string => Array.from(cids).toSorted().join();

const invert = (op: RecordDelta): MstWriteOp => {
	return op.action === 'create'
		? { action: 'delete', key: op.key }
		: { action: 'set', key: op.key, value: op.prev };
};

describe.each(FACTORIES)('$name', (factory) => {
	const subsets: Subset[] = [];

	beforeAll(async () => {
		for (let mask = 0; mask < TREE_COUNT; mask++) {
			const ops = KEYS.flatMap((key, i): MstWriteOp[] => {
				return has(mask, i) ? [{ action: 'set', key, value: VALUES[i]! }] : [];
			});

			const tree = await factory.empty().apply(ops);
			const nodes = new Set((await tree.nodes()).map((node) => node.cid.$link));

			subsets.push({ mask, tree, nodes });
		}
	});

	/** pairs every tree with those up to two keys apart, the empty tree, and the full tree */
	const pairs = function* (): Generator<[Subset, Subset]> {
		for (const a of subsets) {
			const others = new Set([0, TREE_COUNT - 1]);

			for (let i = 0; i < KEYS.length; i++) {
				others.add(a.mask ^ (1 << i));

				// the async trees share their implementation, so they get by with changes to a single key
				if (a.tree.raw instanceof Mst) {
					for (let j = 0; j < i; j++) {
						others.add(a.mask ^ (1 << i) ^ (1 << j));
					}
				}
			}

			for (const mask of others) {
				yield [a, subsets[mask]!];
			}
		}
	};

	it.each(REFERENCE_ROOTS)('agrees with atmst on the root of tree %d', (mask, root) => {
		expect(subsets[mask]!.tree.root.$link).toBe(root);
	});

	it('proves the presence or absence of every key in every tree', async () => {
		for (const { mask, tree } of subsets) {
			for (const [i, key] of KEYS.entries()) {
				const { value, blocks } = await tree.proof(key);
				const expected = has(mask, i) ? VALUES[i]!.$link : undefined;

				expect(value?.$link, `${key} in ${mask}`).toBe(expected);
				// the proof has to hold up without the rest of the tree
				expect((await factory.open(blocks, tree.root).get(key))?.$link, `${key} in ${mask}`).toBe(expected);
			}
		}
	});

	it('diffs trees into the operations and nodes that changed', async () => {
		for (const [a, b] of pairs()) {
			const diff = await a.tree.diff(b.tree);

			const expected = KEYS.flatMap((key, i) => {
				return has(a.mask, i) === has(b.mask, i) ? [] : [`${has(a.mask, i) ? 'delete' : 'create'} ${key}`];
			});

			const label = `${a.mask} -> ${b.mask}`;
			expect(join(diff.ops.map((op) => `${op.action} ${op.key}`)), label).toBe(join(expected));
			expect(join(Array.from(diff.newBlocks.cids(), (cid) => cid.$link)), label).toBe(
				join(b.nodes.difference(a.nodes)),
			);
			expect(join(diff.removedNodes.map((cid) => cid.$link)), label).toBe(join(a.nodes.difference(b.nodes)));
		}
	});

	it('inverts changes using nothing but their covering proofs', async () => {
		for (const [a, b] of pairs()) {
			const { ops } = await a.tree.diff(b.tree);

			const covering = new BlockMap();
			for (const { key } of ops) {
				for (const [cid, bytes] of (await b.tree.coveringProof(key)).entries()) {
					covering.set(cid, bytes);
				}
			}

			if (ops.length === 0) {
				continue;
			}

			const inverse = ops.map(invert);
			for (const order of [inverse, inverse.toReversed()]) {
				const { root } = await factory.open(covering, b.tree.root).apply(order);
				expect(root.$link, `${b.mask} -> ${a.mask}`).toBe(a.tree.root.$link);
			}
		}
	});
});
