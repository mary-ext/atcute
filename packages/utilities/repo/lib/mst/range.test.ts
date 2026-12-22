import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';

import { describe, expect, it, vi } from 'vitest';

import { FACTORIES, type TreeFactory, VALUE_CID, keyAtHeight } from '../_test-util/mst.ts';
import { BlockMap } from '../storage.ts';

import { buildMstFromEntries } from './build.ts';
import { MSTNode } from './node.ts';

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
		const missingCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ missing: true })));

		const root = MSTNode.create(
			[kLeft, kRight],
			[VALUE_CID, VALUE_CID],
			[missingCid, missingCid, missingCid],
		);
		const blocks = new BlockMap([[root.cid, root.bytes]]);
		const tree = factory.open(blocks, root.cid);

		// exact match on kLeft: neither subtrees[0] (all < kLeft) nor subtrees[1] (all > kLeft) should be read
		expect((await tree.entries({ gte: kLeft, lte: kLeft })).map(([k]) => k)).toEqual([kLeft]);
		expect((await tree.entries({ gte: kLeft, lte: kLeft, reverse: true })).map(([k]) => k)).toEqual([kLeft]);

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
		const missingCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ missingChild: true })));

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
