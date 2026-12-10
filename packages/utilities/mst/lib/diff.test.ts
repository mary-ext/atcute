import * as CID from '@atcute/cid';
import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { DeltaType, mstDiff, recordDiff, verySlowMstDiff } from './diff.ts';
import { NodeStore } from './node-store.ts';
import { NodeWrangler } from './node-wrangler.ts';
import { buildExclusionProof, buildInclusionProof, verifyExclusion, verifyInclusion } from './proof.ts';
import { MemoryBlockStore, OverlayBlockStore } from './stores.ts';
import { computeKeyHeight } from './utils/key-height.ts';

const createCid = async (data: string) => {
	const bytes = encodeUtf8(data);
	return CID.toCidLink(await CID.create(0x55, bytes));
};

describe('mstDiff', () => {
	it('should detect created records', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		// Build tree A with 2 records
		let rootA: string | null = null;
		rootA = await wrangler.putRecord(rootA, 'a/1', await createCid('value-a1'));
		rootA = await wrangler.putRecord(rootA, 'b/2', await createCid('value-b2'));

		// Build tree B with 3 records (added c/3)
		let rootB: string | null = null;
		rootB = await wrangler.putRecord(rootB, 'a/1', await createCid('value-a1'));
		rootB = await wrangler.putRecord(rootB, 'b/2', await createCid('value-b2'));
		rootB = await wrangler.putRecord(rootB, 'c/3', await createCid('value-c3'));

		const [created, deleted] = await mstDiff(store, rootA, rootB);

		expect(created.size).toBeGreaterThan(0);
		// Note: deleted might contain the old root node that was replaced
		// expect(deleted.size).toBe(0);

		// Verify record diff
		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		expect(deltas.length).toBe(1);
		expect(deltas[0]!.deltaType).toBe(DeltaType.CREATED);
		expect(deltas[0]!.path).toBe('c/3');
		expect(deltas[0]!.priorValue).toBe(null);
		expect(deltas[0]!.laterValue).not.toBe(null);
	});

	it('should detect deleted records', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		// Build tree A with 3 records
		let rootA: string | null = null;
		rootA = await wrangler.putRecord(rootA, 'a/1', await createCid('value-a1'));
		rootA = await wrangler.putRecord(rootA, 'b/2', await createCid('value-b2'));
		rootA = await wrangler.putRecord(rootA, 'c/3', await createCid('value-c3'));

		// Build tree B with 2 records (deleted c/3)
		let rootB: string | null = null;
		rootB = await wrangler.putRecord(rootB, 'a/1', await createCid('value-a1'));
		rootB = await wrangler.putRecord(rootB, 'b/2', await createCid('value-b2'));

		const [created, deleted] = await mstDiff(store, rootA, rootB);

		// Note: created might contain the new root node that was created
		// expect(created.size).toBe(0);
		expect(deleted.size).toBeGreaterThan(0);

		// Verify record diff
		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		expect(deltas.length).toBe(1);
		expect(deltas[0]!.deltaType).toBe(DeltaType.DELETED);
		expect(deltas[0]!.path).toBe('c/3');
		expect(deltas[0]!.priorValue).not.toBe(null);
		expect(deltas[0]!.laterValue).toBe(null);
	});

	it('should detect updated records', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		// Build tree A
		let rootA: string | null = null;
		rootA = await wrangler.putRecord(rootA, 'a/1', await createCid('value-a1'));
		rootA = await wrangler.putRecord(rootA, 'b/2', await createCid('value-b2'));

		// Build tree B with updated value for b/2
		let rootB: string | null = null;
		rootB = await wrangler.putRecord(rootB, 'a/1', await createCid('value-a1'));
		rootB = await wrangler.putRecord(rootB, 'b/2', await createCid('value-b2-updated'));

		const [created, deleted] = await mstDiff(store, rootA, rootB);

		expect(created.size).toBeGreaterThan(0);
		expect(deleted.size).toBeGreaterThan(0);

		// Verify record diff
		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		expect(deltas.length).toBe(1);
		expect(deltas[0]!.deltaType).toBe(DeltaType.UPDATED);
		expect(deltas[0]!.path).toBe('b/2');
		expect(deltas[0]!.priorValue).not.toBe(null);
		expect(deltas[0]!.laterValue).not.toBe(null);
		expect(deltas[0]!.priorValue?.$link).not.toBe(deltas[0]!.laterValue?.$link);
	});

	it('should handle identical trees', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		let root: string | null = null;
		root = await wrangler.putRecord(root, 'a/1', await createCid('value-a1'));
		root = await wrangler.putRecord(root, 'b/2', await createCid('value-b2'));

		const [created, deleted] = await mstDiff(store, root, root);

		expect(created.size).toBe(0);
		expect(deleted.size).toBe(0);

		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		expect(deltas.length).toBe(0);
	});

	it('should handle empty to non-empty tree', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		const emptyRoot = (await store.get(null).then((n) => n.cid())).$link;

		let rootB: string | null = null;
		rootB = await wrangler.putRecord(rootB, 'a/1', await createCid('value-a1'));
		rootB = await wrangler.putRecord(rootB, 'b/2', await createCid('value-b2'));

		const [created, deleted] = await mstDiff(store, emptyRoot, rootB);

		expect(created.size).toBeGreaterThan(0);

		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		expect(deltas.length).toBe(2);
		expect(deltas.every((d) => d.deltaType === DeltaType.CREATED)).toBe(true);
	});

	it('should handle non-empty to empty tree', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		let rootA: string | null = null;
		rootA = await wrangler.putRecord(rootA, 'a/1', await createCid('value-a1'));
		rootA = await wrangler.putRecord(rootA, 'b/2', await createCid('value-b2'));

		const emptyRoot = (await store.get(null).then((n) => n.cid())).$link;

		const [created, deleted] = await mstDiff(store, rootA, emptyRoot);

		expect(deleted.size).toBeGreaterThan(0);

		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		expect(deltas.length).toBe(2);
		expect(deltas.every((d) => d.deltaType === DeltaType.DELETED)).toBe(true);
	});

	it('should handle multiple operations', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		// Tree A: a/1, b/2, c/3
		let rootA: string | null = null;
		rootA = await wrangler.putRecord(rootA, 'a/1', await createCid('value-a1'));
		rootA = await wrangler.putRecord(rootA, 'b/2', await createCid('value-b2'));
		rootA = await wrangler.putRecord(rootA, 'c/3', await createCid('value-c3'));

		// Tree B: a/1 (same), b/2 (updated), d/4 (new), c/3 deleted
		let rootB: string | null = null;
		rootB = await wrangler.putRecord(rootB, 'a/1', await createCid('value-a1'));
		rootB = await wrangler.putRecord(rootB, 'b/2', await createCid('value-b2-updated'));
		rootB = await wrangler.putRecord(rootB, 'd/4', await createCid('value-d4'));

		const [created, deleted] = await mstDiff(store, rootA, rootB);

		const deltas = [];
		for await (const delta of recordDiff(store, created, deleted)) {
			deltas.push(delta);
		}

		// Should have: 1 created (d/4), 1 updated (b/2), 1 deleted (c/3)
		expect(deltas.length).toBe(3);

		const deltasByType = {
			[DeltaType.CREATED]: deltas.filter((d) => d.deltaType === DeltaType.CREATED),
			[DeltaType.UPDATED]: deltas.filter((d) => d.deltaType === DeltaType.UPDATED),
			[DeltaType.DELETED]: deltas.filter((d) => d.deltaType === DeltaType.DELETED),
		};

		expect(deltasByType[DeltaType.CREATED].length).toBe(1);
		expect(deltasByType[DeltaType.CREATED][0]!.path).toBe('d/4');

		expect(deltasByType[DeltaType.UPDATED].length).toBe(1);
		expect(deltasByType[DeltaType.UPDATED][0]!.path).toBe('b/2');

		expect(deltasByType[DeltaType.DELETED].length).toBe(1);
		expect(deltasByType[DeltaType.DELETED][0]!.path).toBe('c/3');
	});
});

describe('verySlowMstDiff', () => {
	it('should match mstDiff results', async () => {
		const store = new NodeStore(new MemoryBlockStore());
		const wrangler = new NodeWrangler(store);

		// Build two different trees
		let rootA: string | null = null;
		rootA = await wrangler.putRecord(rootA, 'a/1', await createCid('value-a1'));
		rootA = await wrangler.putRecord(rootA, 'b/2', await createCid('value-b2'));
		rootA = await wrangler.putRecord(rootA, 'c/3', await createCid('value-c3'));

		let rootB: string | null = null;
		rootB = await wrangler.putRecord(rootB, 'a/1', await createCid('value-a1'));
		rootB = await wrangler.putRecord(rootB, 'b/2', await createCid('value-b2-updated'));
		rootB = await wrangler.putRecord(rootB, 'd/4', await createCid('value-d4'));

		const [createdFast, deletedFast] = await mstDiff(store, rootA, rootB);
		const [createdSlow, deletedSlow] = await verySlowMstDiff(store, rootA, rootB);

		// Both should produce the same sets
		expect(createdFast.size).toBe(createdSlow.size);
		expect(deletedFast.size).toBe(deletedSlow.size);

		for (const cid of createdFast) {
			expect(createdSlow.has(cid)).toBe(true);
		}

		for (const cid of deletedFast) {
			expect(deletedSlow.has(cid)).toBe(true);
		}
	});
});

const setsEqual = (a: Set<string>, b: Set<string>): boolean => {
	if (a.size !== b.size) {
		return false;
	}
	for (const item of a) {
		if (!b.has(item)) {
			return false;
		}
	}
	return true;
};

describe('exhaustive multi-level invariants', () => {
	it('verifies diff, proofs, and inductive inversion across all 32x32 3-level trees', async () => {
		const targetHeights = [0, 1, 0, 2, 0];
		const keys: string[] = [];
		let counter = 0;
		for (const height of targetHeights) {
			while (true) {
				const key = `k/${String(counter++).padStart(2, '0')}`;
				if (computeKeyHeight(key) === height) {
					keys.push(key);
					break;
				}
			}
		}

		const values = await Promise.all(keys.map((k) => createCid(`value-${k}`)));
		const blocks = new MemoryBlockStore();
		const store = new NodeStore(blocks);
		const wrangler = new NodeWrangler(store);

		const emptyRoot = (await store.get(null).then((n) => n.cid())).$link;
		const treeCount = 1 << keys.length;
		const roots: string[] = [];

		for (let mask = 0; mask < treeCount; mask++) {
			let root = emptyRoot;
			for (let bit = 0; bit < keys.length; bit++) {
				if ((mask >> bit) & 1) {
					root = await wrangler.putRecord(root, keys[bit]!, values[bit]!);
				}
			}
			roots.push(root);
		}

		for (let a = 0; a < treeCount; a++) {
			for (let b = 0; b < treeCount; b++) {
				const rootA = roots[a]!;
				const rootB = roots[b]!;
				const label = `tree ${a} -> ${b}`;

				const [created, deleted] = await mstDiff(store, rootA, rootB);
				const [slowCreated, slowDeleted] = await verySlowMstDiff(store, rootA, rootB);

				if (!setsEqual(created, slowCreated)) {
					expect(created, `${label}: created`).toEqual(slowCreated);
				}
				if (!setsEqual(deleted, slowDeleted)) {
					expect(deleted, `${label}: deleted`).toEqual(slowDeleted);
				}

				// verify recordDiff matches exact bitmask difference
				const deltas = await Array.fromAsync(recordDiff(store, created, deleted));
				deltas.sort((x, y) => +(x.path > y.path) - +(x.path < y.path));

				const expectedOps: Array<{
					path: string;
					deltaType: DeltaType;
					priorValue: string | null;
					laterValue: string | null;
				}> = [];
				for (let bit = 0; bit < keys.length; bit++) {
					const inA = ((a >> bit) & 1) === 1;
					const inB = ((b >> bit) & 1) === 1;
					if (!inA && inB) {
						expectedOps.push({
							path: keys[bit]!,
							deltaType: DeltaType.CREATED,
							priorValue: null,
							laterValue: values[bit]!.$link,
						});
					} else if (inA && !inB) {
						expectedOps.push({
							path: keys[bit]!,
							deltaType: DeltaType.DELETED,
							priorValue: values[bit]!.$link,
							laterValue: null,
						});
					}
				}

				if (deltas.length !== expectedOps.length) {
					expect(deltas.length, `${label}: delta count`).toBe(expectedOps.length);
				}

				// verify inclusion/exclusion proofs and no-deletion subset property
				const proofCids = new Set<string>();
				let hasDeletion = false;

				for (let i = 0; i < deltas.length; i++) {
					const delta = deltas[i]!;
					const exp = expectedOps[i]!;
					const prior = delta.priorValue?.$link ?? null;
					const later = delta.laterValue?.$link ?? null;

					if (
						delta.path !== exp.path ||
						delta.deltaType !== exp.deltaType ||
						prior !== exp.priorValue ||
						later !== exp.laterValue
					) {
						expect(
							{ path: delta.path, deltaType: delta.deltaType, priorValue: prior, laterValue: later },
							`${label}: delta[${i}]`,
						).toEqual(exp);
					}

					const proof =
						delta.deltaType === DeltaType.DELETED
							? await buildExclusionProof(store, rootB, delta.path)
							: await buildInclusionProof(store, rootB, delta.path);

					if (delta.deltaType === DeltaType.DELETED) {
						hasDeletion = true;
					}
					for (const cid of proof) {
						proofCids.add(cid);
					}
				}

				if (!hasDeletion) {
					for (const cid of proofCids) {
						if (!created.has(cid)) {
							expect(created.has(cid), `${label}: proof cid ${cid} should be in created`).toBe(true);
						}
					}
				}

				// verify proofs against a minimal proof-only blockstore
				if (deltas.length > 0) {
					const proofBlocks = new MemoryBlockStore();
					for (const cid of proofCids) {
						const bytes = blocks.blocks.get(cid);
						if (bytes !== undefined) {
							proofBlocks.blocks.set(cid, bytes);
						}
					}
					const proofStore = new NodeStore(proofBlocks);
					for (const delta of deltas) {
						if (delta.deltaType === DeltaType.DELETED) {
							await verifyExclusion(proofStore, rootB, delta.path);
						} else {
							await verifyInclusion(proofStore, rootB, delta.path);
						}
					}
				}

				// verify inductive inversion reproduces rootA from rootB
				const overlay = new OverlayBlockStore(new MemoryBlockStore(), blocks);
				const invWrangler = new NodeWrangler(new NodeStore(overlay));

				let currentRoot = rootB;
				for (let i = deltas.length - 1; i >= 0; i--) {
					const delta = deltas[i]!;
					if (delta.priorValue === null) {
						currentRoot = await invWrangler.deleteRecord(currentRoot, delta.path);
					} else {
						currentRoot = await invWrangler.putRecord(currentRoot, delta.path, delta.priorValue);
					}
				}

				if (currentRoot !== rootA) {
					expect(currentRoot, `${label}: inverted root`).toBe(rootA);
				}
			}
		}
	});
});
