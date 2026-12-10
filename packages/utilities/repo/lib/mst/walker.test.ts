import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { InvalidMstNodeError } from '../errors.ts';

import { getKeyHeight } from './key.ts';
import { MSTNode } from './node.ts';
import { NodeWalker, matchesLower, matchesUpper, normalizeRange } from './walker.ts';

const VALUE_CID = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ $type: 'com.example.test' })));

// find keys at specific heights for deterministic structural tests
const keyAtHeight = (prefix: string, targetHeight: number): string => {
	for (let i = 0; i < 100_000; i++) {
		const key = `${prefix}/${String(i).padStart(5, '0')}`;
		if (getKeyHeight(key) === targetHeight) {
			return key;
		}
	}
	throw new Error(`could not find key at height ${targetHeight}`);
};

describe('NodeWalker', () => {
	it('handles an empty root node', () => {
		const walker = NodeWalker.create(MSTNode.empty());

		expect(walker.height).toBe(0);
		expect(walker.done).toBe(true);
		expect(walker.canGoRight).toBe(false);
		expect(walker.subtree).toBeNull();
	});

	it('rejects a keyless intermediate root when rootHeight is not provided', () => {
		const keyless = MSTNode.create([], [], [VALUE_CID]);
		expect(() => NodeWalker.create(keyless)).toThrow(InvalidMstNodeError);

		const withHeight = NodeWalker.create(keyless, { rootHeight: 2 });
		expect(withHeight.height).toBe(2);
		expect(withHeight.subtree).toEqual(VALUE_CID);
	});

	it('walks a multi-level tree sans-I/O', () => {
		const kLeft = keyAtHeight('a.col', 0);
		const kMid = keyAtHeight('b.col', 1);
		const kRight = keyAtHeight('c.col', 0);

		const leftChild = MSTNode.create([kLeft], [VALUE_CID], [null, null]);
		const rightChild = MSTNode.create([kRight], [VALUE_CID], [null, null]);
		const root = MSTNode.create([kMid], [VALUE_CID], [leftChild.cid, rightChild.cid]);

		const nodes = new Map<string, MSTNode>([
			[leftChild.cid.$link, leftChild],
			[rightChild.cid.$link, rightChild],
		]);

		const walker = NodeWalker.create(root);
		const seen: string[] = [];

		while (!walker.done) {
			while (walker.subtree !== null) {
				walker.down(nodes.get(walker.subtree.$link)!);
			}
			walker.rightOrUp();
			seen.push(walker.lpath);
		}

		expect(seen).toEqual([kLeft, kMid, kRight]);
	});

	it('rejects empty non-root children, wrong heights, and out-of-bounds child keys when untrusted', () => {
		const kMid = keyAtHeight('b.col', 1);
		const kLowWrongBound = keyAtHeight('c.col', 0); // > kMid, illegal in left subtree!
		const kHighWrongBound = keyAtHeight('a.col', 0); // < kMid, illegal in right subtree!
		const kWrongHeight = keyAtHeight('a.col', 2);

		const root = MSTNode.create([kMid], [VALUE_CID], [VALUE_CID, VALUE_CID]);

		// empty child rejected
		{
			const walker = NodeWalker.create(root);
			expect(() => walker.down(MSTNode.empty())).toThrow(/cannot be empty/);
		}

		// inconsistent height rejected
		{
			const walker = NodeWalker.create(root);
			const wrongHeightNode = MSTNode.create([kWrongHeight], [VALUE_CID], [null, null]);
			expect(() => walker.down(wrongHeightNode)).toThrow(/inconsistent mst subtree height/);
		}

		// child key >= rpath rejected
		{
			const walker = NodeWalker.create(root);
			const badLeft = MSTNode.create([kLowWrongBound], [VALUE_CID], [null, null]);
			expect(() => walker.down(badLeft)).toThrow(/upper bound/);
		}

		// child key <= lpath rejected
		{
			const walker = NodeWalker.create(root);
			walker.right();
			const badRight = MSTNode.create([kHighWrongBound], [VALUE_CID], [null, null]);
			expect(() => walker.down(badRight)).toThrow(/lower bound/);
		}

		// descending below height 0 rejected
		{
			const h0Key = keyAtHeight('a.col', 0);
			const h0Node = MSTNode.create([h0Key], [VALUE_CID], [VALUE_CID, null]);
			const walker = NodeWalker.create(h0Node);
			expect(() => walker.down(MSTNode.create([kHighWrongBound], [VALUE_CID], [null, null]))).toThrow(
				/below height 0/,
			);
		}
	});
});

describe('normalizeRange', () => {
	it('computes prefix bounds and intersects them with gt/gte/lt/lte', () => {
		const range = normalizeRange({ prefix: 'app.bsky.feed.post/' });
		expect(range).not.toBeNull();
		expect(matchesLower('app.bsky.feed.post/a', range!.lower)).toBe(true);
		expect(matchesUpper('app.bsky.feed.post/zzzz', range!.upper)).toBe(true);
		expect(matchesUpper('app.bsky.feed.post0', range!.upper)).toBe(false);
		expect(matchesLower('app.bsky.feed.post.', range!.lower)).toBe(false);

		const tightened = normalizeRange({
			prefix: 'app.bsky.feed.post/',
			gt: 'app.bsky.feed.post/100',
			lte: 'app.bsky.feed.post/200',
			reverse: true,
			limit: 10,
		});
		expect(tightened).toEqual({
			lower: { value: 'app.bsky.feed.post/100', inclusive: false },
			upper: { value: 'app.bsky.feed.post/200', inclusive: true },
			reverse: true,
			limit: 10,
		});
	});

	it('returns null for empty ranges and non-positive limits', () => {
		expect(normalizeRange({ limit: 0 })).toBeNull();
		expect(normalizeRange({ limit: -1 })).toBeNull();
		expect(normalizeRange({ gt: 'b', lt: 'a' })).toBeNull();
		expect(normalizeRange({ gt: 'a', lte: 'a' })).toBeNull();
		expect(normalizeRange({ gte: 'a', lt: 'a' })).toBeNull();
		expect(normalizeRange({ gte: 'a', lte: 'a' })).not.toBeNull();
	});
});
