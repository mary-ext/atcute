import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { CidMap } from './cid-map.ts';

// matching heads produce colliding map keys
const cidOf = (head: number, tail: number, codec: 0x55 | 0x71 = CID.CODEC_DCBOR): CID.Cid => {
	const digest = new Uint8Array(32);
	digest.fill(head, 0, 4);
	digest[31] = tail;

	return CID.fromDigest(codec, digest);
};

describe('CidMap', () => {
	it('stores, checks, and retrieves values while tracking size', () => {
		const map = new CidMap<string>();
		const a = cidOf(1, 1);
		const b = cidOf(2, 1);

		expect(map.size).toBe(0);
		expect(map.has(a.bytes)).toBe(false);

		map.set(a.bytes, 'a');
		map.set(b.bytes, 'b');

		expect(map.size).toBe(2);
		expect(map.has(a.bytes)).toBe(true);
		expect(map.has(b.bytes)).toBe(true);
		expect(map.has(cidOf(3, 1).bytes)).toBe(false);

		expect(map.get(a.bytes)).toBe('a');
		expect(map.get(b.bytes)).toBe('b');
		expect(map.get(cidOf(3, 1).bytes)).toBeUndefined();
	});

	it('distinguishes CIDs that share a key', () => {
		const map = new CidMap<string>();
		const a = cidOf(1, 1);
		const b = cidOf(1, 2);
		const c = cidOf(1, 3);

		map.set(a.bytes, 'a');
		// compare the full CID even before a collision is stored
		expect(map.get(b.bytes)).toBeUndefined();
		expect(map.has(b.bytes)).toBe(false);

		map.set(b.bytes, 'b');
		map.set(c.bytes, 'c');

		expect(map.size).toBe(3);
		expect(map.get(a.bytes)).toBe('a');
		expect(map.get(b.bytes)).toBe('b');
		expect(map.get(c.bytes)).toBe('c');
		expect(map.has(c.bytes)).toBe(true);
		expect(map.get(cidOf(1, 4).bytes)).toBeUndefined();
		expect(map.has(cidOf(1, 4).bytes)).toBe(false);
	});

	it('distinguishes codecs over the same digest', () => {
		const map = new CidMap<string>();
		const cbor = cidOf(1, 1, CID.CODEC_DCBOR);
		const raw = cidOf(1, 1, CID.CODEC_RAW);

		map.set(cbor.bytes, 'cbor');
		expect(map.get(raw.bytes)).toBeUndefined();

		map.set(raw.bytes, 'raw');
		expect(map.size).toBe(2);
		expect(map.get(cbor.bytes)).toBe('cbor');
		expect(map.get(raw.bytes)).toBe('raw');
	});

	it('overwrites the value for the same CID without changing size', () => {
		const map = new CidMap<string>();
		const a = cidOf(1, 1);
		const b = cidOf(1, 2);

		map.set(a.bytes, 'first');
		map.set(a.bytes, 'second');
		expect(map.get(a.bytes)).toBe('second');
		expect(map.size).toBe(1);

		// overwrite after a collision
		map.set(b.bytes, 'b');
		map.set(a.bytes, 'third');
		expect(map.get(a.bytes)).toBe('third');
		expect(map.size).toBe(2);
		expect([...map.entries()]).toHaveLength(2);
	});

	it('deletes values, including from collided slots, returning whether removed', () => {
		const map = new CidMap<string>();
		const a = cidOf(1, 1);
		const b = cidOf(1, 2);
		const c = cidOf(2, 1);

		map.set(c.bytes, 'c');
		// a colliding CID must not delete the stored entry
		expect(map.delete(cidOf(2, 2).bytes)).toBe(false);
		expect(map.get(c.bytes)).toBe('c');
		expect(map.size).toBe(1);

		expect(map.delete(c.bytes)).toBe(true);
		expect(map.delete(c.bytes)).toBe(false);
		expect(map.get(c.bytes)).toBeUndefined();
		expect(map.size).toBe(0);

		map.set(a.bytes, 'a');
		map.set(b.bytes, 'b');
		expect(map.delete(a.bytes)).toBe(true);
		expect(map.delete(a.bytes)).toBe(false);

		expect(map.size).toBe(1);
		expect(map.get(a.bytes)).toBeUndefined();
		expect(map.get(b.bytes)).toBe('b');

		expect(map.delete(b.bytes)).toBe(true);
		expect(map.size).toBe(0);
	});

	it('clears all entries', () => {
		const map = new CidMap<string>();
		map.set(cidOf(1, 1).bytes, 'a');
		map.set(cidOf(1, 2).bytes, 'b');

		map.clear();
		expect(map.size).toBe(0);
		expect([...map.entries()]).toEqual([]);
	});

	it('lists entries by CID string and raw bytes', () => {
		const map = new CidMap<string>();
		const a = cidOf(1, 1);
		const b = cidOf(1, 2);
		const c = cidOf(2, 1);

		map.set(a.bytes, 'a');
		map.set(b.bytes, 'b');
		map.set(c.bytes, 'c');

		expect(new Map(map.entries())).toEqual(
			new Map([
				[CID.toString(a), 'a'],
				[CID.toString(b), 'b'],
				[CID.toString(c), 'c'],
			]),
		);

		const raw = [...map.rawEntries()];
		expect(raw).toHaveLength(3);
		expect(new Map(raw.map(([bytes, value]) => [CID.toString(CID.decode(bytes)), value]))).toEqual(
			new Map([
				[CID.toString(a), 'a'],
				[CID.toString(b), 'b'],
				[CID.toString(c), 'c'],
			]),
		);
	});

	it('handles heavy insert, delete, and reinsert churn', () => {
		const map = new CidMap<number>();
		const ref = new Map<number, Uint8Array>();

		for (let i = 0; i < 400; i++) {
			const digest = new Uint8Array(32);
			digest[0] = i & 0xff;
			digest[1] = (i >>> 8) & 0xff;
			digest[31] = (i * 37) & 0xff;
			const bytes = CID.fromDigest(CID.CODEC_DCBOR, digest).bytes;
			map.set(bytes, i);
			ref.set(i, bytes);
		}

		for (let i = 0; i < 400; i += 2) {
			expect(map.delete(ref.get(i)!)).toBe(true);
			expect(map.delete(ref.get(i)!)).toBe(false);
		}

		expect(map.size).toBe(200);
		for (let i = 0; i < 400; i++) {
			const expected = i % 2 === 0 ? undefined : i;
			expect(map.get(ref.get(i)!)).toBe(expected);
			expect(map.has(ref.get(i)!)).toBe(expected !== undefined);
		}

		// reinsert deleted entries
		for (let i = 0; i < 400; i += 2) {
			map.set(ref.get(i)!, i + 1000);
		}

		expect(map.size).toBe(400);
		for (let i = 0; i < 400; i++) {
			expect(map.get(ref.get(i)!)).toBe(i % 2 === 0 ? i + 1000 : i);
		}
	});

	it('rejects non-36-byte CID buffers', () => {
		const map = new CidMap<string>();
		expect(() => map.set(new Uint8Array(35), 'short')).toThrow(RangeError);
		expect(() => map.get(new Uint8Array(37))).toThrow(RangeError);
		expect(() => map.has(new Uint8Array(0))).toThrow(RangeError);
		expect(() => map.delete(new Uint8Array(32))).toThrow(RangeError);
	});
});
