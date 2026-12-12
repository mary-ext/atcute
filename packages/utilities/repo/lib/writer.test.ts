import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { encodeCommit, signCommit } from './commit.ts';
import { BlockMismatchError, InvalidSwapError, MissingBlockError, RepoError } from './errors.ts';
import { AsyncMst } from './mst/async.ts';
import { EMPTY_NODE_CID } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import { fromUint8Array } from './reader.ts';
import { type AsyncBlockSource, BlockMap } from './storage.ts';
import { fromStream } from './streamed-reader.ts';
import { verifyInductiveCommit, verifyRecord, verifyRecordProof, verifyRepo } from './verify.ts';
import {
	buildRecordProofCar,
	buildRecordProofCarAsync,
	exportRepoCar,
	exportRepoCarAsync,
	prepareCommit,
	stageWrites,
	stageWritesAsync,
} from './writer.ts';

const toAsyncSource = (map: BlockMap): AsyncBlockSource => ({
	async get(cid) {
		return map.get(cid);
	},
	async getMany(cids) {
		return cids.map((cid) => map.get(cid));
	},
});

const persistCommit = (
	db: BlockMap,
	newBlocks: BlockMap,
	removedNodes: readonly CidLink[],
	commitCid?: CidLink,
	commitBytes?: Uint8Array,
): void => {
	if (commitCid !== undefined && commitBytes !== undefined) {
		db.set(commitCid, commitBytes);
	}
	for (const [cid, bytes] of newBlocks.entries()) {
		db.set(cid, bytes);
	}
	for (const oldCid of removedNodes) {
		db.delete(oldCid);
	}
};

describe('writer (stageWrites, stageWritesAsync, prepareCommit, buildRecordProofCar)', () => {
	it('runs a full sync PDS lifecycle (genesis -> multi-op -> no-op -> empty) verified via verifyInductiveCommit', async () => {
		const keypair = await Secp256k1PrivateKeyExportable.createKeypair();
		const did = 'did:plc:syncpds1234567890abcdef';
		const db = new BlockMap();

		// 1. genesis empty commit (0 records)
		const genesisStaged = stageWrites({ blocks: db, prevData: null, writes: [] });
		expect(genesisStaged.data.$link).toBe(EMPTY_NODE_CID.$link);
		expect(genesisStaged.ops).toEqual([]);
		expect(genesisStaged.removedNodes).toEqual([]);
		expect(genesisStaged.newBlocks.has(EMPTY_NODE_CID)).toBe(true);

		const genesisCommit = await signCommit(
			{ version: 3, did, data: genesisStaged.data, rev: '3l5q5fjentc2a', prev: null },
			keypair,
		);
		const genesisEncoded = encodeCommit(genesisCommit);
		persistCommit(
			db,
			genesisStaged.newBlocks,
			genesisStaged.removedNodes,
			genesisEncoded.cid,
			genesisEncoded.bytes,
		);

		genesisStaged.relevantBlocks.set(genesisEncoded.cid, genesisEncoded.bytes);
		const genesisCar = genesisStaged.relevantBlocks.toCar([genesisEncoded.cid]);
		const verifiedGenesis = await verifyInductiveCommit({
			blocks: genesisCar,
			ops: genesisStaged.ops,
			prevData: null,
			did,
			rev: genesisCommit.rev,
			publicKey: keypair,
		});
		expect(verifiedGenesis.ops).toEqual([]);

		// 2. create two posts with IDENTICAL record content (duplicate record CID!)
		const postA = { $type: 'app.bsky.feed.post', text: 'duplicate content' };
		const postB = { $type: 'app.bsky.feed.post', text: 'unique content' };

		const s2 = stageWrites({
			blocks: db,
			prevData: genesisStaged.data,
			writes: [
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3k0001', record: postA },
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3k0002', record: postA },
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3k0003', record: postB },
			],
		});
		expect(s2.ops).toHaveLength(3);
		expect(s2.removedLeaves).toEqual([]);

		const c2 = await signCommit(
			{ version: 3, did, data: s2.data, rev: '3l5q5fjentc2b', prev: null },
			keypair,
		);
		const e2 = encodeCommit(c2);
		persistCommit(db, s2.newBlocks, s2.removedNodes, e2.cid, e2.bytes);

		s2.relevantBlocks.set(e2.cid, e2.bytes);
		const v2 = await verifyInductiveCommit({
			blocks: s2.relevantBlocks.toCar([e2.cid]),
			ops: s2.ops,
			prevData: genesisStaged.data,
			did,
			rev: c2.rev,
			publicKey: keypair,
		});
		expect(v2.ops.map((o) => [o.action, o.path, o.record])).toEqual([
			['create', 'app.bsky.feed.post/3k0001', postA],
			['create', 'app.bsky.feed.post/3k0002', postA],
			['create', 'app.bsky.feed.post/3k0003', postB],
		]);

		// 3. multi-op: delete 3k0001 (shared CID with 3k0002!), update 3k0003, no-op update 3k0002
		const postBUpdated = { $type: 'app.bsky.feed.post', text: 'updated content' };
		const s3 = stageWrites({
			blocks: db,
			prevData: s2.data,
			writes: [
				{ action: 'delete', collection: 'app.bsky.feed.post', rkey: '3k0001', swapRecord: s2.ops[0]!.cid! },
				{ action: 'update', collection: 'app.bsky.feed.post', rkey: '3k0002', record: postA },
				{
					action: 'update',
					collection: 'app.bsky.feed.post',
					rkey: '3k0003',
					record: postBUpdated,
					swapRecord: s2.ops[2]!.cid!,
				},
			],
		});
		// no-op update on 3k0002 is omitted from ops
		expect(s3.ops.map((o) => [o.action, o.path])).toEqual([
			['delete', 'app.bsky.feed.post/3k0001'],
			['update', 'app.bsky.feed.post/3k0003'],
		]);
		// removedLeaves kept separate from removedNodes so non-refcounting PDSes don't delete 3k0002's shared record!
		expect(s3.removedLeaves.map((c) => c.$link).toSorted()).toEqual(
			[s2.ops[0]!.cid!.$link, s2.ops[2]!.cid!.$link].toSorted(),
		);

		const c3 = await signCommit(
			{ version: 3, did, data: s3.data, rev: '3l5q5fjentc2c', prev: null },
			keypair,
		);
		const e3 = encodeCommit(c3);
		persistCommit(db, s3.newBlocks, s3.removedNodes, e3.cid, e3.bytes);

		s3.relevantBlocks.set(e3.cid, e3.bytes);
		const v3 = await verifyInductiveCommit({
			blocks: s3.relevantBlocks.toCar([e3.cid]),
			ops: s3.ops,
			prevData: s2.data,
			did,
			rev: c3.rev,
			publicKey: keypair,
		});
		expect(v3.ops[0]!.action).toBe('delete');
		expect(v3.ops[1]!.record).toEqual(postBUpdated);

		// 4. buildRecordProofCar for existing record (inclusion) & deleted record (exclusion)
		const inclusionCar = buildRecordProofCar({
			blocks: db,
			commitBytes: e3.bytes,
			collection: 'app.bsky.feed.post',
			rkey: '3k0003',
		});
		const verifiedInc = await verifyRecord({
			did,
			collection: 'app.bsky.feed.post',
			rkey: '3k0003',
			publicKey: keypair,
			carBytes: inclusionCar,
		});
		expect(verifiedInc.record).toEqual(postBUpdated);
		expect(verifiedInc.commit.rev).toBe(c3.rev);

		const exclusionCar = buildRecordProofCar({
			blocks: db,
			commitBytes: e3.bytes,
			collection: 'app.bsky.feed.post',
			rkey: '3k0001',
		});
		const verifiedExc = await verifyRecordProof({
			did,
			collection: 'app.bsky.feed.post',
			rkey: '3k0001',
			publicKey: keypair,
			carBytes: exclusionCar,
		});
		expect(verifiedExc.status).toBe('absent');
		expect(verifiedExc.commitCid.$link).toBe(e3.cid.$link);

		// 5. delete all remaining records -> tree returns to EMPTY_NODE_CID
		const s4 = stageWrites({
			blocks: db,
			prevData: s3.data,
			writes: [
				{ action: 'delete', collection: 'app.bsky.feed.post', rkey: '3k0002' },
				{ action: 'delete', collection: 'app.bsky.feed.post', rkey: '3k0003' },
			],
		});
		expect(s4.data.$link).toBe(EMPTY_NODE_CID.$link);
		expect(s4.newBlocks.has(EMPTY_NODE_CID)).toBe(true);
	});

	it('supports prepareCommit and stageWritesAsync with both sync and async block sources', async () => {
		const keypair = await Secp256k1PrivateKeyExportable.createKeypair();
		const did = 'did:plc:asyncpds1234567890abcd';
		const db = new BlockMap();

		// genesis commit via prepareCommit over async source
		const p1 = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: toAsyncSource(db),
			signer: keypair,
			writes: [
				{
					action: 'create',
					collection: 'app.bsky.actor.profile',
					rkey: 'self',
					record: { $type: 'app.bsky.actor.profile', displayName: 'Alice' },
				},
			],
		});
		persistCommit(db, p1.newBlocks, p1.removedNodes);

		const v1 = await verifyInductiveCommit({
			blocks: p1.relevantBlocks.toCar([p1.cid]),
			ops: p1.ops,
			prevData: null,
			did,
			rev: p1.commit.rev,
			publicKey: keypair,
		});
		expect(v1.ops).toHaveLength(1);
		expect(v1.ops[0]!.record).toEqual({ $type: 'app.bsky.actor.profile', displayName: 'Alice' });

		// follow-up commit via prepareCommit over sync BlockMap directly
		const p2 = await prepareCommit({
			did,
			rev: '3l5q5fjentc2b',
			prevData: p1.data,
			blocks: db,
			signer: keypair,
			writes: [
				{
					action: 'update',
					collection: 'app.bsky.actor.profile',
					rkey: 'self',
					record: { $type: 'app.bsky.actor.profile', displayName: 'Alice v2' },
				},
			],
		});
		persistCommit(db, p2.newBlocks, p2.removedNodes);

		const asyncProofCar = await buildRecordProofCarAsync({
			blocks: toAsyncSource(db),
			commitBytes: p2.commitBytes,
			collection: 'app.bsky.actor.profile',
			rkey: 'self',
		});
		const verified = await verifyRecord({
			did,
			collection: 'app.bsky.actor.profile',
			rkey: 'self',
			publicKey: keypair,
			carBytes: asyncProofCar,
		});
		expect(verified.record).toEqual({ $type: 'app.bsky.actor.profile', displayName: 'Alice v2' });

		// direct stageWritesAsync check
		const staged = await stageWritesAsync({
			blocks: toAsyncSource(db),
			prevData: p2.data,
			writes: [{ action: 'delete', collection: 'app.bsky.actor.profile', rkey: 'self' }],
		});
		expect(staged.data.$link).toBe(EMPTY_NODE_CID.$link);
		expect(Mst.open(staged.newBlocks, staged.data).get('app.bsky.actor.profile/self')).toBeNull();
	});

	it('enforces swapRecord, duplicate path, and existence preconditions in sync and async staging', async () => {
		const db = new BlockMap();
		const initial = stageWrites({
			blocks: db,
			prevData: null,
			writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'a', record: { text: 'hi' } }],
		});
		persistCommit(db, initial.newBlocks, initial.removedNodes);

		const wrongCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ wrong: true })));

		// create on existing key -> InvalidSwapError
		expect(() =>
			stageWrites({
				blocks: db,
				prevData: initial.data,
				writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'a', record: { text: 'dup' } }],
			}),
		).toThrow(InvalidSwapError);
		await expect(
			stageWritesAsync({
				blocks: toAsyncSource(db),
				prevData: initial.data,
				writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'a', record: { text: 'dup' } }],
			}),
		).rejects.toThrow(InvalidSwapError);

		// update with wrong swapRecord -> InvalidSwapError
		expect(() =>
			stageWrites({
				blocks: db,
				prevData: initial.data,
				writes: [
					{
						action: 'update',
						collection: 'app.bsky.feed.post',
						rkey: 'a',
						record: { text: 'v2' },
						swapRecord: wrongCid,
					},
				],
			}),
		).toThrow(InvalidSwapError);

		// delete with wrong swapRecord -> InvalidSwapError
		expect(() =>
			stageWrites({
				blocks: db,
				prevData: initial.data,
				writes: [{ action: 'delete', collection: 'app.bsky.feed.post', rkey: 'a', swapRecord: wrongCid }],
			}),
		).toThrow(InvalidSwapError);

		// update/delete nonexistent record without swap -> RepoError
		expect(() =>
			stageWrites({
				blocks: db,
				prevData: initial.data,
				writes: [
					{ action: 'update', collection: 'app.bsky.feed.post', rkey: 'missing', record: { text: 'x' } },
				],
			}),
		).toThrow(RepoError);
		expect(() =>
			stageWrites({
				blocks: db,
				prevData: initial.data,
				writes: [{ action: 'delete', collection: 'app.bsky.feed.post', rkey: 'missing' }],
			}),
		).toThrow(RepoError);

		// duplicate paths in a single batch -> RepoError
		expect(() =>
			stageWrites({
				blocks: db,
				prevData: initial.data,
				writes: [
					{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'b', record: { text: '1' } },
					{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'b', record: { text: '2' } },
				],
			}),
		).toThrow(RepoError);

		// Mst.get confirms initial key still intact
		expect(Mst.open(db, initial.data).get('app.bsky.feed.post/a')?.$link).toBe(initial.ops[0]!.cid!.$link);

		// stageWritesAsync rejects duplicate paths before querying blocks and coalesces concurrent root loads
		let getCalls = 0;
		let getManyCalls = 0;
		const instrumented: AsyncBlockSource = {
			async get(cid) {
				getCalls++;
				return db.get(cid);
			},
			async getMany(cids) {
				getManyCalls++;
				return cids.map((cid) => db.get(cid));
			},
		};

		await expect(
			stageWritesAsync({
				blocks: instrumented,
				prevData: initial.data,
				writes: [
					{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'b', record: { text: '1' } },
					{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'b', record: { text: '2' } },
				],
			}),
		).rejects.toThrow(RepoError);
		expect(getCalls).toBe(0);

		const multiStaged = await stageWritesAsync({
			blocks: instrumented,
			prevData: initial.data,
			writes: Array.from({ length: 40 }, (_, i) => ({
				action: 'create' as const,
				collection: 'app.bsky.feed.post',
				rkey: `k${String(i).padStart(3, '0')}`,
				record: { text: `post ${i}` },
			})),
		});
		expect(multiStaged.ops).toHaveLength(40);
		// all 40 concurrent base.get() calls coalesce onto a single fetch of the cold root block
		expect(getCalls).toBe(1);

		// verify cold AsyncMst.coveringProof batches merge-boundary loads via getMany and matches sync
		persistCommit(db, multiStaged.newBlocks, multiStaged.removedNodes);
		const syncTree = Mst.open(db, multiStaged.data);
		const asyncTree = AsyncMst.open(instrumented, multiStaged.data);
		for (const op of multiStaged.ops) {
			const syncProof = syncTree.coveringProof(op.path);
			const asyncProof = await asyncTree.coveringProof(op.path);
			expect(asyncProof.size).toBe(syncProof.size);
		}
		expect(getManyCalls).toBeGreaterThan(0);
	});

	it('exports repositories in canonical preorder (sync and async) including empty repos and shared record CIDs', async () => {
		const keypair = await Secp256k1PrivateKeyExportable.createKeypair();
		const did = 'did:plc:exporttest1234567890abcd';
		const db = new BlockMap();

		// 1. empty repo export
		const empty = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: db,
			signer: keypair,
			writes: [],
		});
		persistCommit(db, empty.newBlocks, empty.removedNodes);

		const emptySyncCar = concat(Array.from(exportRepoCar({ blocks: db, commitCid: empty.cid })));
		const emptyAsyncCar = concat(
			await Array.fromAsync(exportRepoCarAsync({ blocks: toAsyncSource(db), commitCid: empty.cid })),
		);
		expect(emptyAsyncCar).toEqual(emptySyncCar);
		expect(Array.from(fromUint8Array(emptySyncCar))).toEqual([]);

		// 2. multi-level repo with 60 records including duplicate record content across distant keys
		const sharedRecord = { $type: 'app.bsky.feed.like', subject: 'same' };
		const populated = await prepareCommit({
			did,
			rev: '3l5q5fjentc2b',
			prevData: empty.data,
			blocks: db,
			signer: keypair,
			writes: Array.from({ length: 60 }, (_, i) => ({
				action: 'create' as const,
				collection: 'app.bsky.feed.like',
				rkey: `k${String(i).padStart(4, '0')}`,
				record: i % 5 === 0 ? sharedRecord : { $type: 'app.bsky.feed.like', n: i },
			})),
		});
		persistCommit(db, populated.newBlocks, populated.removedNodes);

		const syncCar = concat(Array.from(exportRepoCar({ blocks: db, commitCid: populated.cid })));
		let getCalls = 0;
		let getManyCalls = 0;
		const batchedAsyncSource: AsyncBlockSource = {
			async get(cid) {
				getCalls++;
				return db.get(cid);
			},
			async getMany(cids) {
				getManyCalls++;
				return cids.map((cid) => db.get(cid));
			},
		};
		const asyncCar = concat(
			await Array.fromAsync(exportRepoCarAsync({ blocks: batchedAsyncSource, commitCid: populated.cid })),
		);
		// sync and async exporters produce byte-for-byte identical CARs
		expect(asyncCar).toEqual(syncCar);
		// async exporter batches per-node records and children via getMany instead of N+1 sequential gets
		expect(getManyCalls).toBeGreaterThan(0);
		expect(getCalls + getManyCalls).toBeLessThan(35);

		// verify commit is first block and root MST node is second block
		const rawEntries = Array.from(CAR.fromUint8Array(syncCar));
		expect(CID.toString(rawEntries[0]!.cid)).toBe(populated.cid.$link);
		expect(CID.toString(rawEntries[1]!.cid)).toBe(populated.data.$link);

		// round-trip through both sync and streaming readers (shared CIDs repeated in place -> 0 missing!)
		const syncRead = Array.from(fromUint8Array(syncCar), (e) => `${e.collection}/${e.rkey}`);
		expect(syncRead).toHaveLength(60);

		await using streamReader = fromStream(new Blob([syncCar]).stream());
		const streamRead = await Array.fromAsync(streamReader, (e) => `${e.collection}/${e.rkey}`);
		expect(streamReader.missingBlocks).toEqual([]);
		expect(streamRead.toSorted()).toEqual(syncRead);

		// missing record block throws MissingBlockError
		const missingRecDb = new BlockMap(db.entries());
		missingRecDb.delete(populated.ops[0]!.cid!);
		expect(() => Array.from(exportRepoCar({ blocks: missingRecDb, commitCid: populated.cid }))).toThrow(
			MissingBlockError,
		);
		await expect(
			Array.fromAsync(exportRepoCarAsync({ blocks: toAsyncSource(missingRecDb), commitCid: populated.cid })),
		).rejects.toThrow(MissingBlockError);

		// tampered record block throws BlockMismatchError when verifyBlocks is true
		const tamperedDb = new BlockMap(db.entries());
		tamperedDb.set(populated.ops[0]!.cid!, CBOR.encode({ tampered: true }));
		expect(() => Array.from(exportRepoCar({ blocks: tamperedDb, commitCid: populated.cid }))).toThrow(
			BlockMismatchError,
		);
	});

	it('builds the same proof CARs from a reused tree handle (sync and async)', async () => {
		const keypair = await Secp256k1PrivateKeyExportable.createKeypair();
		const did = 'did:plc:prooftree1234567890abcd';
		const db = new BlockMap();

		const first = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: db,
			signer: keypair,
			writes: Array.from({ length: 60 }, (_, i) => ({
				action: 'create' as const,
				collection: 'app.bsky.feed.post',
				rkey: `k${String(i).padStart(4, '0')}`,
				record: { $type: 'app.bsky.feed.post', text: `post ${i}` },
			})),
		});
		persistCommit(db, first.newBlocks, first.removedNodes);

		const second = await prepareCommit({
			did,
			rev: '3l5q5fjentc2b',
			prevData: first.data,
			blocks: db,
			signer: keypair,
			writes: [{ action: 'delete', collection: 'app.bsky.feed.post', rkey: 'k0007' }],
		});
		persistCommit(db, second.newBlocks, second.removedNodes);

		const tree = Mst.open(db, second.data);
		const asyncTree = AsyncMst.open(toAsyncSource(db), second.data);

		// present, deleted, and never-existing keys
		for (const rkey of ['k0000', 'k0031', 'k0059', 'k0007', 'zzzz']) {
			const expected = buildRecordProofCar({
				blocks: db,
				commitBytes: second.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey,
			});
			const fromTree = buildRecordProofCar({
				tree,
				blocks: db,
				commitBytes: second.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey,
			});
			const fromAsyncTree = await buildRecordProofCarAsync({
				tree: asyncTree,
				blocks: toAsyncSource(db),
				commitBytes: second.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey,
			});
			expect(fromTree).toEqual(expected);
			expect(fromAsyncTree).toEqual(expected);

			const verified = await verifyRecordProof({
				did,
				collection: 'app.bsky.feed.post',
				rkey,
				publicKey: keypair,
				carBytes: fromTree,
			});
			expect(verified.status).toBe(rkey === 'k0007' || rkey === 'zzzz' ? 'absent' : 'present');
		}

		// a tree from another commit is rejected rather than producing an unverifiable proof
		const staleTree = Mst.open(db, first.data);
		expect(() =>
			buildRecordProofCar({
				tree: staleTree,
				blocks: db,
				commitBytes: second.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey: 'k0000',
			}),
		).toThrow(RepoError);
		await expect(
			buildRecordProofCarAsync({
				tree: AsyncMst.open(toAsyncSource(db), first.data),
				blocks: toAsyncSource(db),
				commitBytes: second.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey: 'k0000',
			}),
		).rejects.toThrow(RepoError);

		// the record block is still checked against its CID
		const tamperedDb = new BlockMap(db);
		tamperedDb.set(first.ops[0]!.cid!, CBOR.encode({ tampered: true }));
		expect(() =>
			buildRecordProofCar({
				tree,
				blocks: tamperedDb,
				commitBytes: second.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey: 'k0000',
			}),
		).toThrow(BlockMismatchError);
	});
});

describe('genesis fast path', () => {
	it('builds unsorted genesis writes without a block source and verifies via verifyInductiveCommit and verifyRepo', async () => {
		const keypair = await Secp256k1PrivateKeyExportable.createKeypair();
		const did = 'did:plc:genesisfastpath123456';

		// intentionally unsorted keys
		const writes = Array.from({ length: 40 }, (_, i) => ({
			action: 'create' as const,
			collection: i % 2 === 0 ? 'app.bsky.feed.post' : 'app.bsky.feed.like',
			rkey: `k${String((i * 17) % 40).padStart(4, '0')}`,
			record: { n: i },
		}));

		const staged = stageWrites({ prevData: null, writes });
		const stagedAsync = await stageWritesAsync({ prevData: null, writes });
		expect(staged.data.$link).toBe(stagedAsync.data.$link);
		expect(staged.newBlocks).not.toBe(staged.relevantBlocks);

		const prepared = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			writes,
			signer: keypair,
		});
		expect(prepared.data.$link).toBe(staged.data.$link);

		const firehoseCar = prepared.relevantBlocks.toCar([prepared.cid]);
		const verifiedCommit = await verifyInductiveCommit({
			blocks: firehoseCar,
			ops: prepared.ops,
			prevData: null,
			did,
			rev: prepared.commit.rev,
			publicKey: keypair,
		});
		expect(verifiedCommit.ops).toHaveLength(40);

		const exportedCar = concat(
			Array.from(exportRepoCar({ blocks: prepared.newBlocks, commitCid: prepared.cid })),
		);
		const verifiedRepo = await verifyRepo({ carBytes: exportedCar, did, publicKey: keypair });
		expect(Array.from(verifiedRepo)).toHaveLength(40);
	});
});
