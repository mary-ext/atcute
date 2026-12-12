import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';

import { expect, it } from 'vitest';

import { type AsyncBlockSource, BlockMap } from '../storage.ts';

import { AsyncMst } from './async.ts';
import { EMPTY_NODE_CID } from './node.ts';
import { OverlayAsyncSource } from './overlay.ts';
import { Mst } from './sync.ts';

const VALUES = Array.from({ length: 3 }, (_, n) => {
	return CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ n })));
});

const keyOf = (n: number): string => `app.bsky.feed.post/k${String(n).padStart(4, '0')}`;

it('keeps every handle of a long unpersisted chain readable as superseded blocks are dropped', async () => {
	// no caching, so every read goes through the overlay
	let tree = Mst.empty(undefined, { cacheSize: 0 });
	let asyncTree = AsyncMst.empty(undefined, { cacheSize: 0 });

	const model = new Map<string, string>();
	const snapshots: { tree: Mst; asyncTree: AsyncMst; entries: [string, string][] }[] = [];

	const sortedModel = (): [string, string][] => {
		return [...model].toSorted(([a], [b]) => (a < b ? -1 : 1));
	};

	for (let i = 0; i < 600; i++) {
		const key = keyOf((i * 37) % 150);

		if (i % 5 === 4) {
			model.delete(key);
			tree = tree.apply([{ action: 'delete', key }]).tree;
			asyncTree = (await asyncTree.apply([{ action: 'delete', key }])).tree;
		} else {
			const value = VALUES[i % VALUES.length]!;
			model.set(key, value.$link);
			tree = tree.apply([{ action: 'set', key, value }]).tree;
			asyncTree = (await asyncTree.apply([{ action: 'set', key, value }])).tree;
		}

		if (i % 60 === 59) {
			snapshots.push({ tree, asyncTree, entries: sortedModel() });
		}
	}

	for (const snapshot of snapshots) {
		expect(Array.from(snapshot.tree.entries(), ([key, cid]) => [key, cid.$link])).toEqual(snapshot.entries);
		expect(await Array.fromAsync(snapshot.asyncTree.entries(), ([key, cid]) => [key, cid.$link])).toEqual(
			snapshot.entries,
		);
	}
});

const extend = (base: AsyncBlockSource): OverlayAsyncSource => {
	return OverlayAsyncSource.extend(base, new BlockMap(), EMPTY_NODE_CID);
};

it('only offers getMany if the base source has it', () => {
	const getOnly: AsyncBlockSource = { get: async () => null };
	const batching: AsyncBlockSource = { ...getOnly, getMany: async (cids) => cids.map(() => null) };

	expect(extend(extend(getOnly)).getMany).toBeUndefined();
	expect(extend(extend(batching)).getMany).toBeDefined();
});

it('keeps handles independent when branching off the same one', () => {
	const parent = Mst.empty(undefined, { cacheSize: 0 }).apply(
		Array.from({ length: 50 }, (_, i) => ({ action: 'set', key: keyOf(i), value: VALUES[0]! })),
	).tree;

	const branches = Array.from({ length: 20 }, (_, i) => {
		return parent.apply([{ action: 'set', key: keyOf(100 + i), value: VALUES[1]! }]).tree;
	});

	expect(Array.from(parent.entries())).toHaveLength(50);
	branches.forEach((branch, i) => {
		branch.verify();
		expect(Array.from(branch.entries(), ([key]) => key).at(-1)).toBe(keyOf(100 + i));
	});
});
