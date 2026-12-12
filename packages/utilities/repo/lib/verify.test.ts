import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { P256PrivateKeyExportable } from '@atcute/crypto';
import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { encodeCommit } from './commit.ts';
import {
	BlockMismatchError,
	CommitVerificationError,
	InvalidMstNodeError,
	InvalidProofError,
	MissingBlockError,
} from './errors.ts';
import { getKeyHeight } from './mst/key.ts';
import { EMPTY_NODE_CID, MSTNode } from './mst/node.ts';
import { BlockMap } from './storage.ts';
import { verifyInductiveCommit, verifyRecord, verifyRecordProof, verifyRepo } from './verify.ts';
import { buildRecordProofCar, exportRepoCar, prepareCommit } from './writer.ts';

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

const keyAtHeight = (collection: string, height: number): string => {
	for (let i = 0; ; i++) {
		const key = `${collection}/${String(i).padStart(5, '0')}`;
		if (getKeyHeight(key) === height) {
			return key;
		}
	}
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
		const missingNodeCar = new BlockMap([[c1.cid, c1.commitBytes]]).toCar([c1.cid]);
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
		const missingRecCar = incBlocks.toCar([c1.cid]);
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
		const badCar = new BlockMap([
			[badCommitCid, badCommitBytes],
			[badRoot.cid, badRoot.bytes],
			[badChild.cid, badChild.bytes],
		]).toCar([badCommitCid]);
		await expect(
			verifyRecordProof({
				carBytes: badCar,
				collection: 'app.bsky.feed.post',
				rkey: 'aaaa',
				publicKey: null,
			}),
		).rejects.toThrow(InvalidMstNodeError);
	});

	it('proves absence of keys taller than the root', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const did = 'did:plc:tallexclusiontest1234';

		const commit = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			signer: keypair,
			writes: Array.from({ length: 20 }, (_, i) => ({
				action: 'create' as const,
				collection: 'app.bsky.feed.post',
				rkey: `k${String(i * 2).padStart(4, '0')}`,
				record: { n: i },
			})),
		});
		const rootHeight = MSTNode.deserialize(commit.newBlocks.get(commit.data)!).height!;

		let checked = 0;
		for (let i = 0; i < 1000; i++) {
			const rkey = `k${String((i % 20) * 2 + 1).padStart(4, '0')}x${i}`;
			if (getKeyHeight(`app.bsky.feed.post/${rkey}`) <= rootHeight) {
				continue;
			}

			const carBytes = buildRecordProofCar({
				blocks: commit.newBlocks,
				commitBytes: commit.commitBytes,
				collection: 'app.bsky.feed.post',
				rkey,
			});
			const result = await verifyRecordProof({
				carBytes,
				collection: 'app.bsky.feed.post',
				rkey,
				publicKey: null,
			});
			expect(result.status).toBe('absent');
			checked++;
		}
		expect(checked).toBeGreaterThan(0);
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

		const carBytes = next.relevantBlocks.toCar([next.cid]);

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

		const c1Car = c1.relevantBlocks.toCar([c1.cid]);
		const c2Car = c2.relevantBlocks.toCar([c2.cid]);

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
		const missingRecordBlocks = new BlockMap(c1.relevantBlocks);
		missingRecordBlocks.delete(c1.ops[0]!.cid!);
		await expect(
			verifyInductiveCommit({
				blocks: missingRecordBlocks.toCar([c1.cid]),
				ops: c1.ops,
				prevData: null,
				publicKey: null,
			}),
		).rejects.toThrow(MissingBlockError);

		// tampered record block in CAR
		const tamperedBlocks = new BlockMap(c1.relevantBlocks);
		tamperedBlocks.set(c1.ops[0]!.cid!, CBOR.encode({ text: 'forged' }));
		await expect(
			verifyInductiveCommit({
				blocks: tamperedBlocks.toCar([c1.cid]),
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

	it('rejects malformed trees that still invert to prevData', async () => {
		const recordBytes = CBOR.encode({ ok: true });
		const recordCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, recordBytes));

		const leaf = MSTNode._trusted([keyAtHeight('m.m', 0)], [recordCid], [null, null], undefined);
		const tall = MSTNode._trusted([keyAtHeight('n.n', 1)], [recordCid], [leaf.cid, null], undefined);

		const verify = async (prev: MSTNode, root: MSTNode, path: string) => {
			const { cid, bytes } = encodeCommit({
				version: 3,
				did: 'did:plc:malformedinductive1234',
				data: root.cid,
				rev: '3l5q5fjentc2b',
				prev: null,
				sig: CBOR.toBytes(new Uint8Array(64)),
			});
			const carBytes = new BlockMap([
				[cid, bytes],
				[recordCid, recordBytes],
				...[leaf, tall, root].map((node): [CID.CidLink, Uint8Array] => [node.cid, node.bytes]),
			]).toCar([cid]);

			return await verifyInductiveCommit({
				blocks: carBytes,
				ops: [{ action: 'create', path, cid: recordCid }],
				prevData: prev.cid,
				publicKey: null,
			});
		};

		const createdLow = keyAtHeight('z.z', 0);
		const createdMid = keyAtHeight('z.z', 1);
		const misplaced = keyAtHeight('a.a', 1);

		// sanity check: the same shape is fine when the key belongs there
		const valid = MSTNode._trusted([createdMid], [recordCid], [leaf.cid, null], undefined);
		await expect(verify(leaf, valid, createdMid)).resolves.toBeDefined();

		// key attached in a new root, above nodes taller than it
		const inverted = MSTNode._trusted([createdLow], [recordCid], [tall.cid, null], undefined);
		await expect(verify(tall, inverted, createdLow)).rejects.toThrow(InvalidMstNodeError);

		// key attached on the wrong side of a subtree
		const unsorted = MSTNode._trusted([misplaced], [recordCid], [leaf.cid, null], undefined);
		await expect(verify(leaf, unsorted, misplaced)).rejects.toThrow(InvalidMstNodeError);
	});
});

describe('verifyRepo', () => {
	it('verifies a full repo CAR, strips unreachable blocks, and iterates all records', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const otherKey = await P256PrivateKeyExportable.createKeypair();
		const did = 'did:plc:verifyrepotest123456';
		const db = new BlockMap();

		const c1 = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: db,
			signer: keypair,
			writes: [
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'a', record: { text: 'alpha' } },
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'b', record: { text: 'beta' } },
				{ action: 'create', collection: 'app.bsky.feed.post', rkey: 'c', record: { text: 'alpha' } }, // shared record CID
			],
		});
		for (const [cid, bytes] of c1.newBlocks) {
			db.set(cid, bytes);
		}

		const fullCar = concat(Array.from(exportRepoCar({ blocks: db, commitCid: c1.cid })));

		// verified with did + publicKey
		const verified = await verifyRepo({ carBytes: fullCar, did, publicKey: keypair });
		expect(verified.commitCid.$link).toBe(c1.cid.$link);
		expect(verified.commit.did).toBe(did);
		expect(verified.blocks.size).toBe(c1.newBlocks.size);

		const entries = Array.from(verified).map((e) => [e.collection, e.rkey, e.record]);
		expect(entries).toEqual([
			['app.bsky.feed.post', 'a', { text: 'alpha' }],
			['app.bsky.feed.post', 'b', { text: 'beta' }],
			['app.bsky.feed.post', 'c', { text: 'alpha' }],
		]);

		// unverified signature mode (e.g. importRepo) still checks DID and structure
		const unsignedOk = await verifyRepo({ carBytes: fullCar, did, publicKey: null });
		expect(Array.from(unsignedOk)).toHaveLength(3);

		// unreachable junk (even corrupted) is ignored and excluded from verified.blocks
		const withJunk = new BlockMap(c1.newBlocks);
		const junkCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ junk: true })));
		withJunk.set(junkCid, CBOR.encode({ corrupted: true }));
		const verifiedClean = await verifyRepo({
			carBytes: withJunk.toCar([c1.cid]),
			did,
			publicKey: keypair,
		});
		expect(verifiedClean.blocks.has(junkCid)).toBe(false);
		expect(verifiedClean.blocks.size).toBe(c1.newBlocks.size);

		// wrong key / wrong DID
		await expect(verifyRepo({ carBytes: fullCar, did, publicKey: otherKey })).rejects.toThrow(
			CommitVerificationError,
		);
		await expect(verifyRepo({ carBytes: fullCar, did: 'did:plc:other', publicKey: null })).rejects.toThrow(
			CommitVerificationError,
		);

		// missing record block throws MissingBlockError
		const missingLeaf = new BlockMap(c1.newBlocks);
		missingLeaf.delete(c1.ops[0]!.cid!);
		await expect(
			verifyRepo({ carBytes: missingLeaf.toCar([c1.cid]), did, publicKey: keypair }),
		).rejects.toThrow(MissingBlockError);

		// tampered record block throws BlockMismatchError
		const tamperedLeaf = new BlockMap(c1.newBlocks);
		tamperedLeaf.set(c1.ops[0]!.cid!, CBOR.encode({ text: 'tampered' }));
		await expect(
			verifyRepo({ carBytes: tamperedLeaf.toCar([c1.cid]), did, publicKey: keypair }),
		).rejects.toThrow(BlockMismatchError);
	});

	it('verifies an empty repository and rejects invalid MST structure and cycles', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const did = 'did:plc:emptyrepotest123456';

		const empty = await prepareCommit({
			did,
			rev: '3l5q5fjentc2a',
			prevData: null,
			blocks: new BlockMap(),
			signer: keypair,
			writes: [],
		});
		const emptyCar = empty.newBlocks.toCar([empty.cid]);
		const verifiedEmpty = await verifyRepo({ carBytes: emptyCar, did, publicKey: keypair });
		expect(Array.from(verifiedEmpty)).toEqual([]);
		expect(verifiedEmpty.blocks.size).toBe(2);

		// invalid MST bounds
		const recBytes = CBOR.encode({ ok: true });
		const recCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, recBytes));
		const badChild = MSTNode._trusted(['app.bsky.feed.post/zzzz'], [recCid], [null, null], 0);
		const badRoot = MSTNode._trusted(['app.bsky.feed.post/mmmm'], [recCid], [badChild.cid, null], 1);
		const badCommitBytes = CBOR.encode({
			version: 3,
			did,
			data: badRoot.cid,
			rev: '3l5q5fjentc2b',
			prev: null,
			sig: CBOR.toBytes(new Uint8Array(64)),
		});
		const badCommitCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, badCommitBytes));
		const badCar = new BlockMap([
			[badCommitCid, badCommitBytes],
			[badRoot.cid, badRoot.bytes],
			[badChild.cid, badChild.bytes],
			[recCid, recBytes],
		]).toCar([badCommitCid]);
		await expect(verifyRepo({ carBytes: badCar, did, publicKey: null })).rejects.toThrow(InvalidMstNodeError);

		// shared subtree CID ends up out of bounds (B2/827649 has height 2, keyless intermediate has height 1)
		const leafChild = MSTNode._trusted(['A0/374913'], [recCid], [null, null], 0);
		const sharedChild = MSTNode._trusted([], [], [leafChild.cid], null);
		const dupRoot = MSTNode._trusted(['B2/827649'], [recCid], [sharedChild.cid, sharedChild.cid], 2);
		const dupCommitBytes = CBOR.encode({
			version: 3,
			did,
			data: dupRoot.cid,
			rev: '3l5q5fjentc2c',
			prev: null,
			sig: CBOR.toBytes(new Uint8Array(64)),
		});
		const dupCommitCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, dupCommitBytes));
		const dupCar = new BlockMap([
			[dupCommitCid, dupCommitBytes],
			[dupRoot.cid, dupRoot.bytes],
			[sharedChild.cid, sharedChild.bytes],
			[leafChild.cid, leafChild.bytes],
			[recCid, recBytes],
		]).toCar([dupCommitCid]);
		await expect(verifyRepo({ carBytes: dupCar, did, publicKey: null })).rejects.toThrow(InvalidMstNodeError);

		// exporting it would otherwise repeat the subtree for every link
		const dupBlocks = BlockMap.fromCar(dupCar).blocks;
		for (const trusted of [false, true]) {
			expect(() => {
				return Array.from(exportRepoCar({ blocks: dupBlocks, commitCid: dupCommitCid, trusted }));
			}).toThrow(InvalidMstNodeError);
		}
	});
});
