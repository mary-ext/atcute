import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { P256PrivateKeyExportable } from '@atcute/crypto';

import { describe, expect, it } from 'vitest';

import {
	BlockMismatchError,
	CommitVerificationError,
	InvalidProofError,
	MissingBlockError,
} from './errors.ts';
import { EMPTY_NODE_CID } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import { BlockMap } from './storage.ts';
import { verifyExclusion, verifyInclusion, verifyInductiveCommit } from './verify.ts';
import { prepareCommit } from './writer.ts';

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

describe('verifyInclusion / verifyExclusion', () => {
	it('verifies inclusion and exclusion proofs and rejects false claims or tampered blocks', () => {
		const val = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ text: 'hello' })));
		const { tree } = Mst.empty().apply([
			{ action: 'set', key: 'app.bsky.feed.post/aaaa', value: val },
			{ action: 'set', key: 'app.bsky.feed.post/cccc', value: val },
		]);

		const incProof = tree.proof('app.bsky.feed.post/aaaa');
		expect(verifyInclusion(incProof.blocks, tree.root, 'app.bsky.feed.post/aaaa').$link).toBe(val.$link);
		expect(() => verifyExclusion(incProof.blocks, tree.root, 'app.bsky.feed.post/aaaa')).toThrow(
			InvalidProofError,
		);

		const excProof = tree.proof('app.bsky.feed.post/bbbb');
		expect(() => verifyExclusion(excProof.blocks, tree.root, 'app.bsky.feed.post/bbbb')).not.toThrow();
		expect(() => verifyInclusion(excProof.blocks, tree.root, 'app.bsky.feed.post/bbbb')).toThrow(
			InvalidProofError,
		);

		// missing root block throws MissingBlockError
		expect(() => verifyExclusion(new BlockMap(), tree.root, 'app.bsky.feed.post/bbbb')).toThrow(
			MissingBlockError,
		);

		// tampered proof block throws BlockMismatchError
		const tampered = new BlockMap([[tree.root, CBOR.encode({ e: [], l: null })]]);
		expect(() => verifyExclusion(tampered, tree.root, 'app.bsky.feed.post/bbbb')).toThrow(BlockMismatchError);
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
			verifyInductiveCommit({ blocks: c2Car, ops: c2.ops, prevData: c1.data, did: 'did:plc:other' }),
		).rejects.toThrow(CommitVerificationError);
		await expect(
			verifyInductiveCommit({ blocks: c2Car, ops: c2.ops, prevData: c1.data, rev: 'wrongrev' }),
		).rejects.toThrow(CommitVerificationError);

		// wrong prevData
		await expect(
			verifyInductiveCommit({ blocks: c2Car, ops: c2.ops, prevData: EMPTY_NODE_CID }),
		).rejects.toThrow(InvalidProofError);

		// duplicate op path
		await expect(
			verifyInductiveCommit({ blocks: c1Car, ops: [c1.ops[0]!, c1.ops[0]!], prevData: null }),
		).rejects.toThrow(InvalidProofError);

		// genesis commit cannot contain update/delete
		await expect(
			verifyInductiveCommit({
				blocks: c2Car,
				ops: c2.ops,
				prevData: null,
			}),
		).rejects.toThrow(InvalidProofError);

		// 0-op commit with mismatched data
		await expect(verifyInductiveCommit({ blocks: c2Car, ops: [], prevData: c1.data })).rejects.toThrow(
			InvalidProofError,
		);

		// missing record block in CAR
		const missingRecordBlocks = new BlockMap(c1.relevantBlocks.entries());
		missingRecordBlocks.delete(c1.ops[0]!.cid!);
		await expect(
			verifyInductiveCommit({
				blocks: CAR.writeCar([c1.cid], missingRecordBlocks),
				ops: c1.ops,
				prevData: null,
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
			}),
		).rejects.toThrow(InvalidProofError);
	});
});
