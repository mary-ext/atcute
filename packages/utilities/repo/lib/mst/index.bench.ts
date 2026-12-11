import * as CID from '@atcute/cid';

import { bench, do_not_optimize, run, summary } from 'mitata';

import type { AsyncBlockSource } from '../storage.ts';

import { AsyncMst } from './async.ts';
import { buildMstFromEntries } from './build.ts';
import { Mst } from './sync.ts';

const makeKeys = (count: number): string[] => {
	const keys: string[] = [];
	for (let i = 0; i < count; i++) {
		keys.push(`app.bsky.feed.post/${String(i).padStart(8, '0')}`);
	}
	return keys;
};

const value = CID.toCidLink(CID.fromDigest(CID.CODEC_DCBOR, new Uint8Array(32).fill(7)));
const keys = makeKeys(5_000);

const buildSync = () => {
	let tree = Mst.empty();
	for (const key of keys) {
		tree = tree.apply([{ action: 'set', key, value }]).tree;
	}
	return tree;
};

const buildAsync = async () => {
	let tree = AsyncMst.empty();
	for (const key of keys) {
		tree = (await tree.apply([{ action: 'set', key, value }])).tree;
	}
	return tree;
};

const built = buildSync();
const blocks = Mst.empty().diff(built).newBlocks;
const asyncBlocks: AsyncBlockSource = {
	async get(cid) {
		return blocks.get(cid);
	},
	async getMany(cids) {
		return cids.map((cid) => blocks.get(cid));
	},
};

const warmTree = Mst.open(blocks, built.root, { verifyBlocks: false, cacheSize: 4096 });
for (let i = 0; i < 100; i++) {
	warmTree.get(keys[(i * 49) % keys.length]!);
}

const sortedEntries: [string, typeof value][] = keys.map((key) => [key, value]);

summary(() => {
	bench('buildMstFromEntries: 5k sorted keys', () => {
		return do_not_optimize(buildMstFromEntries(sortedEntries).root);
	});

	bench('sync Mst: set 5k keys', () => {
		return do_not_optimize(buildSync().root);
	});

	bench('async AsyncMst: set 5k keys', async () => {
		return do_not_optimize((await buildAsync()).root);
	});

	bench('sync Mst: walk 5k entries (cold cache, verifyBlocks=false)', () => {
		const tree = Mst.open(blocks, built.root, { verifyBlocks: false });
		let count = 0;
		for (const _ of tree.entries()) {
			count++;
		}
		return do_not_optimize(count);
	});

	bench('async AsyncMst: walk 5k entries (cold cache, verifyBlocks=false)', async () => {
		const tree = AsyncMst.open(asyncBlocks, built.root, { verifyBlocks: false });
		let count = 0;
		for await (const _ of tree.entries()) {
			count++;
		}
		return do_not_optimize(count);
	});

	bench('sync Mst: reverse page (limit 50, cold cache)', () => {
		const tree = Mst.open(blocks, built.root, { verifyBlocks: false });
		const page = Array.from(tree.entries({ prefix: 'app.bsky.feed.post/', reverse: true, limit: 50 }));
		return do_not_optimize(page.length);
	});

	bench('sync Mst: 100 random point gets (warm cache)', () => {
		let hits = 0;
		for (let i = 0; i < 100; i++) {
			if (warmTree.get(keys[(i * 49) % keys.length]!) !== null) {
				hits++;
			}
		}
		return do_not_optimize(hits);
	});
});

await run();
