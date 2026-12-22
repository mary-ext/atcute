import { describe, expect, it } from 'vitest';

import { decode, encode, encodingLength } from './index.ts';

/** the smallest and largest value for each width, as they appear on the wire */
const VECTORS: [value: number, encoded: number[]][] = [
	[0, [0x00]],
	[2 ** 7 - 1, [0x7f]],
	[2 ** 7, [0x80, 0x01]],
	[300, [0xac, 0x02]],
	[2 ** 14 - 1, [0xff, 0x7f]],
	[2 ** 14, [0x80, 0x80, 0x01]],
	[2 ** 21 - 1, [0xff, 0xff, 0x7f]],
	[2 ** 21, [0x80, 0x80, 0x80, 0x01]],
	[2 ** 28 - 1, [0xff, 0xff, 0xff, 0x7f]],
	[2 ** 28, [0x80, 0x80, 0x80, 0x80, 0x01]],
	// the first value which doesn't fit a signed 32-bit integer
	[2 ** 31, [0x80, 0x80, 0x80, 0x80, 0x08]],
	// likewise for unsigned ones
	[2 ** 32, [0x80, 0x80, 0x80, 0x80, 0x10]],
	[2 ** 35 - 1, [0xff, 0xff, 0xff, 0xff, 0x7f]],
	[2 ** 35, [0x80, 0x80, 0x80, 0x80, 0x80, 0x01]],
	[2 ** 42 - 1, [0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]],
	[2 ** 42, [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]],
	[2 ** 49 - 1, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f]],
	[2 ** 49, [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]],
	[Number.MAX_SAFE_INTEGER, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f]],
];

it.each(VECTORS)('encodes and decodes %d', (value, encoded) => {
	const buf = new Uint8Array(10);

	expect(encode(value, buf)).toBe(encoded.length);
	expect(Array.from(buf.subarray(0, encoded.length))).toEqual(encoded);
	expect(encodingLength(value)).toBe(encoded.length);
	expect(decode(Uint8Array.from(encoded))).toEqual({ value, nextOffset: encoded.length });
});

describe('encode', () => {
	it('throws on very large numbers', () => {
		expect(() => encode(2 ** 54 - 1, new Uint8Array(10))).toThrow();
	});

	it('throws on non-integers', () => {
		expect(() => encode(1.9, new Uint8Array(10))).toThrow();
		expect(() => encode(NaN, new Uint8Array(10))).toThrow();
		expect(() => encode(Infinity, new Uint8Array(10))).toThrow();
	});

	it('throws on negative numbers', () => {
		expect(() => encode(-5, new Uint8Array(10))).toThrow();
	});
});

describe('decode', () => {
	it('supports decoding at offset', () => {
		const encoded = new Uint8Array([255, 255, 255]);
		const written = encode(420, encoded, 1);

		const { value, nextOffset } = decode(encoded, 1);

		expect(value).toBe(420);
		expect(nextOffset).toBe(1 + written);
	});

	it('respects length', () => {
		const encoded = new Uint8Array(10);
		encode(16384, encoded);

		expect(() => decode(encoded.subarray(0, 2), 0)).toThrow();
		expect(decode(encoded, 0, 3)).toEqual({ value: 16384, nextOffset: 3 });
	});

	it('throws on values past the maximum safe integer', () => {
		// 2^53 (8-byte varint with high byte 0x10)
		expect(() => decode(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]))).toThrow(
			/exceeds maximum safe integer/,
		);
		// a 9-byte varint encoding a value beyond 2^53
		expect(() => decode(new Uint8Array([0x81, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]))).toThrow(
			/varint too long/,
		);
	});

	it('rejects non-minimal varints', () => {
		for (let len = 2; len <= 8; len++) {
			const zero = new Uint8Array(len).fill(0x80);
			zero[len - 1] = 0x00;
			expect(() => decode(zero)).toThrow(/non-minimal varint/);

			const nonZero = new Uint8Array(len).fill(0x80);
			nonZero[0] = 0x81;
			nonZero[len - 1] = 0x00;
			expect(() => decode(nonZero)).toThrow(/non-minimal varint/);
		}
	});

	it('distinguishes truncation from length limits', () => {
		expect(() => decode(new Uint8Array(0))).toThrow(/unexpected end of data/);
		for (let len = 1; len <= 8; len++) {
			expect(() => decode(new Uint8Array(len).fill(0x80))).toThrow(/unexpected end of data/);
		}

		expect(() => decode(new Uint8Array([0x80, 0x80, 0x01]), 0, 2)).toThrow(/varint too long/);
		expect(() => decode(new Uint8Array(10).fill(0x80))).toThrow(/varint too long/);
	});
});
