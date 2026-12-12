import { writeCarStream } from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { BlockMismatchError, RepoError } from './errors.ts';
import { BlockMap, assertDagCborCid, verifyBlockBytes } from './storage.ts';

describe('BlockMap', () => {
	it('stores, retrieves, deletes, and iterates blocks without base32 churn', () => {
		const bytesA = CBOR.encode({ a: 1 });
		const cidA = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytesA));

		const bytesB = CBOR.encode({ b: 2 });
		const cidB = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytesB));

		const map = new BlockMap([[cidA, bytesA]]);
		map.set(cidB, bytesB);

		expect(map.size).toBe(2);
		expect(map.has(cidA)).toBe(true);
		expect(map.get(cidA)).toEqual(bytesA);
		// works with plain { $link } objects as well as CidLinkWrapper
		expect(map.get({ $link: cidB.$link })).toEqual(bytesB);

		expect([...map.cids()].map((c) => c.$link).toSorted()).toEqual([cidA.$link, cidB.$link].toSorted());
		expect([...map.entries()]).toHaveLength(2);
		expect(new BlockMap(map).size).toBe(2);

		expect(map.delete(cidA)).toBe(true);
		expect(map.delete(cidA)).toBe(false);
		expect(map.size).toBe(1);

		map.clear();
		expect(map.size).toBe(0);
	});

	it('round-trips directly with CAR writeCarStream and BlockMap.fromCar', async () => {
		const bytesA = CBOR.encode({ a: 1 });
		const cidA = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytesA));

		const bytesB = CBOR.encode({ b: 2 });
		const cidB = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytesB));

		const original = new BlockMap([
			[cidA, bytesA],
			[cidB, bytesB],
		]);

		const carBytes = concat(await Array.fromAsync(writeCarStream([cidA], original.carBlocks())));
		expect(original.toCar([cidA])).toEqual(carBytes);
		const { roots, blocks } = BlockMap.fromCar(carBytes);

		expect(roots).toHaveLength(1);
		expect(roots[0]!.$link).toBe(cidA.$link);
		expect(blocks.size).toBe(2);
		expect(blocks.has(cidA)).toBe(true);
		expect(blocks.get(cidA)).toEqual(bytesA);
		expect(blocks.get(cidB)).toEqual(bytesB);

		// verify mutations layered over a CAR-backed BlockMap
		const bytesC = CBOR.encode({ c: 3 });
		const cidC = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytesC));
		const bytesA2 = CBOR.encode({ a: 2 });

		// overwrite existing CAR block
		blocks.set(cidA, bytesA2);
		expect(blocks.size).toBe(2);
		expect(blocks.get(cidA)).toEqual(bytesA2);

		// add new block not in CAR
		blocks.set(cidC, bytesC);
		expect(blocks.size).toBe(3);
		expect(blocks.has(cidC)).toBe(true);

		// delete CAR block (including double delete) and verify iteration skips it
		expect(blocks.delete(cidB)).toBe(true);
		expect(blocks.delete(cidB)).toBe(false);
		expect(blocks.has(cidB)).toBe(false);
		expect(blocks.get(cidB)).toBeNull();
		expect(blocks.size).toBe(2);

		expect([...blocks.cids()].map((c) => c.$link).toSorted()).toEqual([cidA.$link, cidC.$link].toSorted());
		expect([...blocks.entries()]).toHaveLength(2);
		expect([...blocks]).toHaveLength(2);
		expect([...blocks.carBlocks()]).toHaveLength(2);

		// cloning a CAR-backed BlockMap preserves overlay + tombstones independently
		const cloned = new BlockMap(blocks);
		expect(cloned.size).toBe(2);
		expect(cloned.get(cidA)).toEqual(bytesA2);
		expect(cloned.has(cidB)).toBe(false);
		expect(cloned.get(cidC)).toEqual(bytesC);
		cloned.set(cidB, bytesB);
		cloned.delete(cidC);
		expect(blocks.has(cidB)).toBe(false);
		expect(blocks.has(cidC)).toBe(true);

		// re-insert previously deleted CAR block
		blocks.set(cidB, bytesB);
		expect(blocks.size).toBe(3);
		expect(blocks.get(cidB)).toEqual(bytesB);

		// delete overlay-only block and overwritten CAR block
		expect(blocks.delete(cidC)).toBe(true);
		expect(blocks.delete(cidC)).toBe(false);
		expect(blocks.delete(cidA)).toBe(true);
		expect(blocks.size).toBe(1);

		blocks.clear();
		expect(blocks.size).toBe(0);
		expect(blocks.has(cidB)).toBe(false);
		expect([...blocks]).toEqual([]);
	});
});

describe('verifyBlockBytes / assertDagCborCid', () => {
	it('verifies matching bytes and throws BlockMismatchError on mismatch', () => {
		const bytes = CBOR.encode({ hello: 'world' });
		const cid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, bytes));

		expect(() => verifyBlockBytes(cid, bytes)).not.toThrow();
		expect(() => verifyBlockBytes(cid, CBOR.encode({ hello: 'tampered' }))).toThrow(BlockMismatchError);
	});

	it('accepts DAG-CBOR (0x71) CIDs and rejects raw (0x55) CIDs', () => {
		const cborCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ a: 1 })));
		const rawCid = CID.toCidLink(CID.createSync(CID.CODEC_RAW, new Uint8Array([1, 2, 3])));

		expect(assertDagCborCid(cborCid)).toHaveLength(36);
		expect(() => assertDagCborCid(rawCid)).toThrow(RepoError);
	});

	it('rejects malformed CID headers in verifyBlockBytes and assertDagCborCid', () => {
		const bytes = CBOR.encode({ hello: 'world' });
		const badVersion = new CID.CidLinkWrapper(new Uint8Array(36));
		expect(() => verifyBlockBytes(badVersion, bytes)).toThrow(RepoError);
		expect(() => assertDagCborCid(badVersion)).toThrow(RepoError);

		const badDigest = new CID.CidLinkWrapper(
			new Uint8Array([CID.CID_VERSION, CID.CODEC_DCBOR, 0x13, 32, ...new Uint8Array(32)]),
		);
		expect(() => verifyBlockBytes(badDigest, bytes)).toThrow(RepoError);
		expect(() => assertDagCborCid(badDigest)).toThrow(RepoError);
	});
});
