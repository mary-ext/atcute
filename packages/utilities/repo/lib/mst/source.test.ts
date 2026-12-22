import type { CidLink } from '@atcute/cid';

import { describe, expect, it, vi } from 'vitest';

import { VALUE_CID, toAsyncSource } from '../_test-util/mst.ts';
import type { AsyncBlockSource, SyncBlockSource } from '../storage.ts';

import { AsyncMst } from './async.ts';
import { buildMstFromEntries } from './build.ts';
import { Mst } from './sync.ts';

describe('AsyncMst getMany batching', () => {
	it('uses getMany to batch sibling reads in verify, coveringProof, and merge', async () => {
		const built = Mst.empty().apply(
			['A0/374913', 'B1/986427', 'C0/451630', 'D2/269196', 'E0/670489', 'F1/085263', 'G0/765327'].map(
				(key) => ({ action: 'set', key, value: VALUE_CID }),
			),
		);

		const source = toAsyncSource(built.newBlocks);
		const getMany = vi.spyOn(source, 'getMany');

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
