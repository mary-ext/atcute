import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import type { CidLink } from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { FACTORIES, VALUE_CID, VALUE_CID_2, keyAtHeight } from '../_test-util/mst.ts';
import { InvalidMstKeyError } from '../errors.ts';
import { BlockMap } from '../storage.ts';

import { buildMstFromEntries } from './build.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import type { MstWriteOp } from './types.ts';

describe.each(FACTORIES)('$name', (factory) => {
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

		const keyPool = Array.from({ length: 180 }, (_, i) => `app.bsky.feed.post/${String(i).padStart(4, '0')}`);

		const model = new Map<string, CidLink>();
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
				if (op.action === 'set') {
					model.set(op.key, op.value);
				} else {
					model.delete(op.key);
				}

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

			const sorted = Array.from(model).toSorted(([a], [b]) => (a < b ? -1 : 1));
			expect(res.root.$link).toBe(buildMstFromEntries(sorted).root.$link);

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
		const missingCid1 = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ missing: 1 })));
		const missingCid2 = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ missing: 2 })));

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

	it('rejects invalid keys', async () => {
		await expect(factory.empty().set('coll/', VALUE_CID)).rejects.toThrow(InvalidMstKeyError);
	});
});
