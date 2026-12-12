import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { P256PrivateKeyExportable } from '@atcute/crypto';

import { describe, expect, it } from 'vitest';

import {
	BlockMismatchError,
	CommitVerificationError,
	InvalidMstNodeError,
	InvalidProofError,
	MissingBlockError,
} from './errors.ts';
import { EMPTY_NODE_CID, MSTNode } from './mst/node.ts';
import { BlockMap } from './storage.ts';
import { verifyInductiveCommit, verifyRecord, verifyRecordProof } from './verify.ts';
import { buildRecordProofCar, prepareCommit } from './writer.ts';

const permutations = <T>(items: readonly T[]): T[][] => {
	if (items.length <= 1) {
		return [items.slice()];
	}

	const result: T[][] = [];
	for (let i = 0; i < items.length; i++) {
		const head = items[i]!;
		const rest = items.toSpliced(i, 1);
		for (const perm of permutations(rest)) {
			result.push([head, ...perm]);
		}
	}
	return result;
};

describe('verifyRecordProof', () => {
	it('distinguishes present, proven absent, missing path node, missing record block, and bound violations', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const did = 'did:plc:recordprooftest123456';
		const db = new BlockMap();

		const c1 = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: db,
			signer: keypair,
			writes: [
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'aaaa', record: { text: 'hello' } },
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'cccc', record: { text: 'world' } },
			],
		});
		for (const [cid, bytes] of c1.newBlocks.entries()) {
			db.set(cid, bytes);
		}

		// 1. proven present
		const incCar = buildRecordProofCar({
			blocks: db,
			commitBytes: c1.commitBytes,
			collection: 'app.bsky.feed.post',
			rkey: 'aaaa',
		});
		const present = await verifyRecordProof({
			carBytes: incCar,
			collection: 'app.bsky.feed.post',
			rkey: 'aaaa',
			did,
			publicKey: keypair,
		});
		expect(present.status).toBe('present');
		if (present.status === 'present') {
			expect(present.cid.$link).toBe(c1.ops[0]!.cid!.$link);
			expect(present.record).toEqual({ text: 'hello' });
			expect(CBOR.decode(present.bytes)).toEqual({ text: 'hello' });
			expect(present.commitCid.$link).toBe(c1.cid.$link);
			expect(present.commit.rev).toBe('3l5q5fjentc2a');
		}

		// 2. proven absent (null subtree reached)
		const excCar = buildRecordProofCar({
			blocks: db,
			commitBytes: c1.commitBytes,
			collection: 'app.bsky.feed.post',
			rkey: 'bbbb',
		});
		const absent = await verifyRecordProof({
			carBytes: excCar,
			collection: 'app.bsky.feed.post',
			rkey: 'bbbb',
			did,
			publicKey: keypair,
		});
		expect(absent.status).toBe('absent');
		expect(absent.commitCid.$link).toBe(c1.cid.$link);
		expect(absent.commit.rev).toBe('3l5q5fjentc2a');

		// verifyRecord throws InvalidProofError on proven absence
		await expect(
			verifyRecord({
				carBytes: excCar,
				collection: 'app.bsky.feed.post',
				rkey: 'bbbb',
				did,
				publicKey: keypair,
			}),
		).rejects.toThrow(InvalidProofError);

		// 3. missing MST path node throws MissingBlockError (NOT status: 'absent')
		const missingNodeCar = CAR.writeCar([c1.cid], new BlockMap([[c1.cid, c1.commitBytes]]));
		await expect(
			verifyRecordProof({
				carBytes: missingNodeCar,
				collection: 'app.bsky.feed.post',
				rkey: 'bbbb',
				publicKey: null,
			}),
		).rejects.toThrow(MissingBlockError);

		// 4. missing record block throws MissingBlockError (NOT status: 'absent')
		const { blocks: incBlocks } = BlockMap.fromCar(incCar);
		incBlocks.delete(c1.ops[0]!.cid!);
		const missingRecCar = CAR.writeCar([c1.cid], incBlocks);
		await expect(
			verifyRecordProof({
				carBytes: missingRecCar,
				collection: 'app.bsky.feed.post',
				rkey: 'aaaa',
				publicKey: null,
			}),
		).rejects.toThrow(MissingBlockError);

		// 5. child key violating parent (lpath, rpath) bounds throws InvalidMstNodeError
		const valCid = c1.ops[0]!.cid!;
		const badChild = MSTNode._trusted(['app.bsky.feed.post/zzzz'], [valCid], [null, null], 0);
		const badRoot = MSTNode._trusted(['app.bsky.feed.post/mmmm'], [valCid], [badChild.cid, null], 1);
		const badCommitBytes = CBOR.encode({
			version: 3,
			did,
			data: badRoot.cid,
			rev: '3l5q5fjentc2b',
			prev: null,
			sig: CBOR.toBytes(new Uint8Array(64)),
		});
		const badCommitCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, badCommitBytes));
		const badCar = CAR.writeCar(
			[badCommitCid],
			new BlockMap([
				[badCommitCid, badCommitBytes],
				[badRoot.cid, badRoot.bytes],
				[badChild.cid, badChild.bytes],
			]),
		);
		await expect(
			verifyRecordProof({
				carBytes: badCar,
				collection: 'app.bsky.feed.post',
				rkey: 'aaaa',
				publicKey: null,
			}),
		).rejects.toThrow(InvalidMstNodeError);
	});
});

describe('verifyInductiveCommit', () => {
	it('verifies multi-op commits regardless of op permutation order', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const did = 'did:plc:inductivepermtest123456';
		const db = new BlockMap();

		// seed a multi-level tree matching covering-proof multi-op cases
		const seed = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: db,
			signer: keypair,
			writes: [
				{ action: 'create', collection: 'A0', rkey: '374913', record: { n: 1 } },
				{ action: 'create', collection: 'B2', rkey: '827649', record: { n: 2 } },
				{ action: 'create', collection: 'D2', rkey: '269196', record: { n: 3 } },
				{ action: 'create', collection: 'E0', rkey: '670489', record: { n: 4 } },
			],
		});
		for (const [cid, bytes] of seed.newBlocks.entries()) {
			db.set(cid, bytes);
		}

		// multi-op commit: delete B2, delete D2, create C2, update E0
		const next = await prepareCommit({
			did,
			rev: '3l5q5fjentc2b',
			prevData: seed.data,
			blocks: db,
			signer: keypair,
			writes: [
				{ action: 'delete', collection: 'B2', rkey: '827649' },
				{ action: 'delete', collection: 'D2', rkey: '269196' },
				{ action: 'create', collection: 'C2', rkey: '014073', record: { n: 5 } },
				{ action: 'update', collection: 'E0', rkey: '670489', record: { n: 40 } },
			],
		});

		const carBytes = CAR.writeCar([next.cid], next.relevantBlocks);

		// every one of the 4! = 24 op permutations must verify cleanly
		for (const perm of permutations(next.ops)) {
			const verified = await verifyInductiveCommit({
				blocks: carBytes,
				ops: perm,
				prevData: seed.data,
				did,
				rev: next.commit.rev,
				publicKey: keypair,
			});

			expect(verified.cid.$link).toBe(next.cid.$link);
			expect(verified.ops).toHaveLength(4);
		}
	});

	it('rejects bad signatures, DID/rev mismatches, duplicate ops, tampered records, and forged prevData', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const otherKey = await P256PrivateKeyExportable.createKeypair();
		const did = 'did:plc:inductiveerrors123456';
		const db = new BlockMap();

		const c1 = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: db,
			signer: keypair,
			writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '1', record: { text: 'one' } }],
		});
		for (const [cid, bytes] of c1.newBlocks.entries()) {
			db.set(cid, bytes);
		}

		const c2 = await prepareCommit({
			did,
			rev: '3l5q5fjentc2b',
			prevData: c1.data,
			blocks: db,
			signer: keypair,
			writes: [
				{ action: 'update', collection: 'app.bsky.feed.post', rkey: '1', record: { text: 'two' } },
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: '2', record: { text: 'new' } },
			],
		});

		const c1Car = CAR.writeCar([c1.cid], c1.relevantBlocks);
		const c2Car = CAR.writeCar([c2.cid], c2.relevantBlocks);

		// wrong public key
		await expect(
			verifyInductiveCommit({ blocks: c2Car, ops: c2.ops, prevData: c1.data, publicKey: otherKey }),
		).rejects.toThrow(CommitVerificationError);

		// wrong DID / rev
		await expect(
			verifyInductiveCommit({
				blocks: c2Car,
				ops: c2.ops,
				prevData: c1.data,
				did: 'did:plc:other',
				publicKey: null,
			}),
		).rejects.toThrow(CommitVerificationError);
		await expect(
			verifyInductiveCommit({
				blocks: c2Car,
				ops: c2.ops,
				prevData: c1.data,
				rev: 'wrongrev',
				publicKey: null,
			}),
		).rejects.toThrow(CommitVerificationError);

		// wrong prevData
		await expect(
			verifyInductiveCommit({
				blocks: c2Car,
				ops: c2.ops,
				prevData: EMPTY_NODE_CID,
				publicKey: null,
			}),
		).rejects.toThrow(InvalidProofError);

		// duplicate op path
		await expect(
			verifyInductiveCommit({
				blocks: c1Car,
				ops: [c1.ops[0]!, c1.ops[0]!],
				prevData: null,
				publicKey: null,
			}),
		).rejects.toThrow(InvalidProofError);

		// genesis commit cannot contain update/delete
		await expect(
			verifyInductiveCommit({
				blocks: c2Car,
				ops: c2.ops,
				prevData: null,
				publicKey: null,
			}),
		).rejects.toThrow(InvalidProofError);

		// 0-op commit with mismatched data
		await expect(
			verifyInductiveCommit({ blocks: c2Car, ops: [], prevData: c1.data, publicKey: null }),
		).rejects.toThrow(InvalidProofError);

		// missing record block in CAR
		const missingRecordBlocks = new BlockMap(c1.relevantBlocks.entries());
		missingRecordBlocks.delete(c1.ops[0]!.cid!);
		await expect(
			verifyInductiveCommit({
				blocks: CAR.writeCar([c1.cid], missingRecordBlocks),
				ops: c1.ops,
				prevData: null,
				publicKey: null,
			}),
		).rejects.toThrow(MissingBlockError);

		// tampered record block in CAR
		const tamperedBlocks = new BlockMap(c1.relevantBlocks.entries());
		tamperedBlocks.set(c1.ops[0]!.cid!, CBOR.encode({ text: 'forged' }));
		await expect(
			verifyInductiveCommit({
				blocks: CAR.writeCar([c1.cid], tamperedBlocks),
				ops: c1.ops,
				prevData: null,
				publicKey: null,
			}),
		).rejects.toThrow(BlockMismatchError);

		// update op with cid === prev rejected
		await expect(
			verifyInductiveCommit({
				blocks: c2Car,
				ops: [
					{ action: 'update', path: 'app.bsky.feed.post/1', cid: c2.ops[0]!.cid!, prev: c2.ops[0]!.cid! },
					c2.ops[1]!,
				],
				prevData: c1.data,
				publicKey: null,
			}),
		).rejects.toThrow(InvalidProofError);
	});
});
