import { describe, expect, it } from 'vitest';

import {
	FACTORIES,
	VALUE_CID,
	buildDiamondBlocks,
	buildSharedChainBlocks,
	keyAtHeight,
} from '../_test-util/mst.ts';
import { BlockMismatchError, InvalidMstNodeError, MissingBlockError, VisitedCidError } from '../errors.ts';
import { BlockMap } from '../storage.ts';

import { EMPTY_NODE_CID, MSTNode } from './node.ts';

describe.each(FACTORIES)('$name', (factory) => {
	it.each([
		{ name: 'diamond', build: buildDiamondBlocks, trusted: false },
		{ name: 'diamond', build: buildDiamondBlocks, trusted: true },
		{ name: 'shared keyless chain', build: buildSharedChainBlocks, trusted: false },
		{ name: 'shared keyless chain', build: buildSharedChainBlocks, trusted: true },
	])('rejects nodes linked more than once in full traversals ($name, trusted=$trusted)', async (dag) => {
		const { blocks, root } = dag.build(VALUE_CID);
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
		await expect(factory.open(blocks2, rootWithEmptyChild.cid).verify()).rejects.toThrow(InvalidMstNodeError);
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
