import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { CidSet } from './cid-set.ts';

const makeCid = (
	seed: number,
	codec: typeof CID.CODEC_DCBOR | typeof CID.CODEC_RAW = CID.CODEC_DCBOR,
): Uint8Array => {
	const digest = new Uint8Array(32);
	digest[0] = seed & 0xff;
	digest[1] = (seed >>> 8) & 0xff;
	digest[2] = (seed >>> 16) & 0xff;
	digest[3] = (seed >>> 24) & 0xff;
	for (let i = 4; i < 32; i++) {
		digest[i] = (seed * 31 + i) & 0xff;
	}
	return CID.fromDigest(codec, digest).bytes;
};

describe('CidSet', () => {
	it('adds, checks membership, and rejects duplicates', () => {
		const set = new CidSet();
		const a = makeCid(1);
		const aCopy = a.slice();
		const b = makeCid(2);

		expect(set.size).toBe(0);
		expect(set.has(a)).toBe(false);

		expect(set.add(a)).toBe(true);
		expect(set.size).toBe(1);
		expect(set.has(a)).toBe(true);
		expect(set.has(aCopy)).toBe(true);
		expect(set.add(aCopy)).toBe(false);
		expect(set.size).toBe(1);

		expect(set.add(b)).toBe(true);
		expect(set.size).toBe(2);
		expect(set.has(b)).toBe(true);
	});

	it('distinguishes CIDs that differ only in header or tail byte', () => {
		const set = new CidSet();
		const a = makeCid(42, CID.CODEC_DCBOR);
		const diffCodec = makeCid(42, CID.CODEC_RAW);
		const diffTail = a.slice();
		diffTail[35] = (diffTail[35]! + 1) & 0xff;

		expect(set.add(a)).toBe(true);
		expect(set.has(diffCodec)).toBe(false);
		expect(set.has(diffTail)).toBe(false);
		expect(set.add(diffCodec)).toBe(true);
		expect(set.add(diffTail)).toBe(true);
		expect(set.size).toBe(3);
	});

	it('grows across multiple rehashes without losing entries', () => {
		const set = new CidSet();
		const count = 2_000;

		for (let i = 0; i < count; i++) {
			expect(set.add(makeCid(i))).toBe(true);
		}
		expect(set.size).toBe(count);

		for (let i = 0; i < count; i++) {
			expect(set.has(makeCid(i))).toBe(true);
			expect(set.add(makeCid(i))).toBe(false);
		}
		expect(set.has(makeCid(count + 1))).toBe(false);

		set.clear();
		expect(set.size).toBe(0);
		expect(set.has(makeCid(0))).toBe(false);
	});

	it('throws RangeError for non-36-byte buffers', () => {
		const set = new CidSet();
		expect(() => set.add(new Uint8Array(35))).toThrow(RangeError);
		expect(() => set.has(new Uint8Array(37))).toThrow(RangeError);
	});
});
