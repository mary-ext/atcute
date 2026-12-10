import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import { buildMstFromEntries } from './build.ts';
import { EMPTY_NODE_CID } from './node.ts';
import { Mst } from './sync.ts';

const VALUE_CID: CidLink = {
	$link: 'bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454',
};

describe('buildMstFromEntries', () => {
	it('builds the canonical empty tree when given no entries', () => {
		const { root, blocks } = buildMstFromEntries([]);

		expect(root.$link).toBe(EMPTY_NODE_CID.$link);
		expect(blocks.size).toBe(1);
		expect(blocks.has(EMPTY_NODE_CID)).toBe(true);

		const tree = Mst.open(blocks, root);
		tree.verify();
		expect(Array.from(tree.entries())).toEqual([]);
	});

	it('matches known interop root CIDs including singlelayer2 and multi-level gaps', () => {
		// singlelayer2
		{
			const { root, blocks } = buildMstFromEntries([['com.example.record/3jqfcqzm3fx2j', VALUE_CID]]);
			expect(root.$link).toBe('bafyreih7wfei65pxzhauoibu3ls7jgmkju4bspy4t2ha2qdjnzqvoy33ai');
			Mst.open(blocks, root).verify();
		}

		// layers two higher than existing (A h=0, B h=2, C h=0 -> keyless intermediates on both sides)
		{
			const entries: [string, CidLink][] = [
				['com.example.record/3jqfcqzm3ft2j', VALUE_CID],
				['com.example.record/3jqfcqzm3fx2j', VALUE_CID],
				['com.example.record/3jqfcqzm3fz2j', VALUE_CID],
			];
			const { root, blocks } = buildMstFromEntries(entries);
			expect(root.$link).toBe('bafyreiavxaxdz7o7rbvr3zg2liox2yww46t7g6hkehx4i4h3lwudly7dhy');
			Mst.open(blocks, root).verify();
		}
	});

	it('produces the exact same root CID and block set as sequential Mst.set over 2,000 entries', () => {
		const entries: [string, CidLink][] = Array.from({ length: 2_000 }, (_, i) => [
			`app.bsky.feed.post/${String(i).padStart(6, '0')}`,
			CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ i }))),
		]);

		const bulk = buildMstFromEntries(entries);
		const sequential = Mst.empty().apply(entries.map(([key, value]) => ({ type: 'set', key, value })));
		const seqBlocks = Mst.empty().diff(sequential).newBlocks;

		expect(bulk.root.$link).toBe(sequential.root.$link);
		expect(bulk.blocks.size).toBe(seqBlocks.size);
		expect([...bulk.blocks.cids()].map((c) => c.$link).toSorted()).toEqual(
			[...seqBlocks.cids()].map((c) => c.$link).toSorted(),
		);

		const opened = Mst.open(bulk.blocks, bulk.root);
		opened.verify();
		expect(Array.from(opened.entries()).map(([k, v]) => [k, v.$link])).toEqual(
			entries.map(([k, v]) => [k, v.$link]),
		);
	});

	it('rejects unsorted, duplicate, or invalid keys', () => {
		expect(() =>
			buildMstFromEntries([
				['app.bsky.feed.post/b', VALUE_CID],
				['app.bsky.feed.post/a', VALUE_CID],
			]),
		).toThrow(InvalidMstNodeError);

		expect(() =>
			buildMstFromEntries([
				['app.bsky.feed.post/a', VALUE_CID],
				['app.bsky.feed.post/a', VALUE_CID],
			]),
		).toThrow(InvalidMstNodeError);

		expect(() => buildMstFromEntries([['invalid-key', VALUE_CID]])).toThrow(InvalidMstKeyError);
	});
});
