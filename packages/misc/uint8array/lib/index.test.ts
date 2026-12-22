import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import * as node from './index.node.ts';
import * as portable from './index.ts';

type Uint8ArrayImpl = typeof portable;

const isBun = 'Bun' in globalThis;
const impls: [label: string, impl: Uint8ArrayImpl][] = [
	['portable', portable],
	['node', node],
];

if (isBun) {
	impls.push(['bun', await import('./index.bun.ts')]);
}

// #region helpers

const encoder = new TextEncoder();

const bytes = (...values: number[]): Uint8Array<ArrayBuffer> => {
	return Uint8Array.from(values);
};

/** wraps `content` with sentinel bytes on both sides and returns a subarray view over `content` */
const viewOf = (content: number[] | Uint8Array, sentinel = 0xfe): Uint8Array<ArrayBuffer> => {
	const backing = new Uint8Array(content.length + 4).fill(sentinel);
	backing.set(content, 2);
	return backing.subarray(2, 2 + content.length);
};

const toHex = (buf: Uint8Array): string => {
	return Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('hex');
};

const sha256Expected = (data: Uint8Array): string => {
	return createHash('sha256').update(data).digest('hex');
};

/** asserts `buf` is a plain `Uint8Array` (not a Node/Bun `Buffer` subclass) backed by an `ArrayBuffer` */
const expectPlainUint8Array = (buf: Uint8Array, expectedLength?: number): void => {
	expect(buf).toBeInstanceOf(Uint8Array);
	expect(Object.getPrototypeOf(buf)).toBe(Uint8Array.prototype);
	expect(buf.buffer).toBeInstanceOf(ArrayBuffer);

	if (expectedLength !== undefined) {
		expect(buf.length).toBe(expectedLength);
	}
};

// #endregion

// #region test vectors

const utf8Strings = [
	{ label: 'empty', text: '' },
	{ label: 'ascii', text: 'hello world' },
	{ label: 'two-byte', text: 'café' },
	{ label: 'three-byte', text: '你好' },
	{ label: 'surrogate pair', text: '\u{1F600}' },
	{ label: 'leading byte order mark', text: '\uFEFFa' },
	{ label: 'ascii fast-path mod 0', text: 'abcdé' },
	{ label: 'ascii fast-path mod 1', text: 'abcdeé' },
	{ label: 'ascii fast-path mod 2', text: 'abcdefé' },
	{ label: 'ascii fast-path mod 3', text: 'abcdefgé' },
	{ label: 'lone high surrogate', text: '\uD800' },
	{ label: 'lone low surrogate', text: '\uDC00' },
	{ label: 'two lone high surrogates', text: '\uD800\uD800' },
	{ label: 'lone high surrogate then ascii', text: '\uD800X' },
	{ label: 'lone high surrogate then pair', text: '\uD800\u{1F600}' },
	{ label: 'lone high surrogate then two-byte', text: '\uD800é' },
	{ label: 'ascii around lone high surrogate', text: 'a\uD800b' },
	{ label: 'reversed pair', text: '\uDC00\uD800' },
];

const wellFormedUtf8 = [
	{ label: 'empty', bytes: [], text: '' },
	{ label: 'ascii', bytes: [0x68, 0x69], text: 'hi' },
	{ label: 'largest scalar value', bytes: [0xf4, 0x8f, 0xbf, 0xbf], text: '\u{10ffff}' },
	// a stripped BOM would let two distinct byte sequences decode to the same string
	{ label: 'leading byte order mark', bytes: [0xef, 0xbb, 0xbf, 0x61], text: '\uFEFFa' },
	{ label: 'replacement character', bytes: [0xef, 0xbf, 0xbd], text: '\uFFFD' },
	{ label: 'ascii at 24-byte fast path limit', bytes: Array<number>(24).fill(0x61), text: 'a'.repeat(24) },
	{ label: 'ascii past 24-byte fast path limit', bytes: Array<number>(25).fill(0x61), text: 'a'.repeat(25) },
	{ label: 'ascii at 32-byte fast path limit', bytes: Array<number>(32).fill(0x61), text: 'a'.repeat(32) },
	{ label: 'ascii past 32-byte fast path limit', bytes: Array<number>(33).fill(0x61), text: 'a'.repeat(33) },
	{ label: 'long ascii', bytes: Array<number>(40).fill(0x61), text: 'a'.repeat(40) },
	{
		label: 'non-ascii within the fast path range',
		bytes: [...Array<number>(20).fill(0x61), 0xc3, 0xa9],
		text: `${'a'.repeat(20)}é`,
	},
	{
		label: 'non-ascii past the fast path range',
		bytes: [...Array<number>(40).fill(0x61), 0xf0, 0x9f, 0x98, 0x80],
		text: `${'a'.repeat(40)}\u{1F600}`,
	},
];

const malformedUtf8 = [
	{ label: 'bare continuation byte', bytes: [0x80] },
	{ label: 'continuation byte out of place', bytes: [0xe4, 0xbd, 0x20] },
	{ label: 'five-byte sequence', bytes: [0xf8, 0x88, 0x80, 0x80, 0x80] },
	{ label: 'invalid byte after ascii', bytes: [0x61, 0xff] },
	{ label: 'invalid byte within the ascii fast path range', bytes: [...Array<number>(20).fill(0x61), 0xff] },
	{ label: 'invalid byte past the ascii fast path', bytes: [...Array<number>(40).fill(0x61), 0xff] },
	{ label: 'lone high surrogate', bytes: [0xed, 0xa0, 0x80] },
	{ label: 'lone low surrogate', bytes: [0xed, 0xb0, 0x80] },
	{ label: 'overlong nul', bytes: [0xc0, 0x80] },
	{ label: 'overlong solidus', bytes: [0xc0, 0xaf] },
	{ label: 'past the largest scalar value', bytes: [0xf4, 0x90, 0x80, 0x80] },
	{ label: 'truncated four-byte sequence', bytes: [0xf0, 0x9f, 0x98] },
	{ label: 'truncated three-byte sequence', bytes: [0xe4, 0xbd] },
	{ label: 'truncated two-byte sequence', bytes: [0xc3] },
];

const sha256Vectors = [
	{
		label: 'empty',
		input: new Uint8Array(0),
		digest: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
	},
	{
		label: 'abc',
		input: encoder.encode('abc'),
		digest: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
	},
	{
		label: 'two-block padding boundary (56 bytes)',
		input: encoder.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'),
		digest: '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
	},
];

// #endregion

it('exports the same surface across entrypoints', () => {
	const expected = Object.keys(portable).toSorted();

	for (const [label, impl] of impls) {
		expect(Object.keys(impl).toSorted(), label).toEqual(expected);
	}
});

describe.each(impls)('%s', (_, impl) => {
	// #region allocation

	describe('alloc', () => {
		it('returns a zero-filled plain Uint8Array of the requested size', () => {
			for (const size of [0, 1, 16, 1024]) {
				const buf = impl.alloc(size);

				expectPlainUint8Array(buf, size);
				expect(buf.every((b) => b === 0)).toBe(true);
			}
		});
	});

	describe('allocUnsafe', () => {
		it('returns an independent plain Uint8Array of the requested size', () => {
			for (const size of [0, 1, 16, 1024]) {
				const buf = impl.allocUnsafe(size);
				expectPlainUint8Array(buf, size);
			}

			const a = impl.allocUnsafe(16);
			const b = impl.allocUnsafe(16);
			a.fill(0xaa);
			b.fill(0x55);

			expect(a.every((x) => x === 0xaa)).toBe(true);
			expect(b.every((x) => x === 0x55)).toBe(true);
		});
	});

	// #endregion

	// #region comparison & equality

	describe('compare', () => {
		it('compares bytewise and unsigned, not by length first', () => {
			// the byte at index 0 decides it, even though `a` is the shorter buffer
			expect(impl.compare(bytes(2), bytes(1, 255))).toBe(1);
			expect(impl.compare(bytes(1, 255), bytes(2))).toBe(-1);

			// unsigned comparison: 0x80 > 0x7f, 0xff > 0x00
			expect(impl.compare(bytes(0x80), bytes(0x7f))).toBe(1);
			expect(impl.compare(bytes(0x7f), bytes(0x80))).toBe(-1);
			expect(impl.compare(bytes(0xff), bytes(0x00))).toBe(1);

			// a prefix sorts before the buffer extending it
			expect(impl.compare(bytes(1), bytes(1, 0))).toBe(-1);
			expect(impl.compare(bytes(1, 0), bytes(1))).toBe(1);

			const same = bytes(1, 2);
			expect(impl.compare(bytes(), bytes(0))).toBe(-1);
			expect(impl.compare(bytes(1, 2), bytes(1, 2))).toBe(0);
			expect(impl.compare(same, same)).toBe(0);
			expect(impl.compare(bytes(), bytes())).toBe(0);
		});

		it('sorts bytewise as a comparator', () => {
			const sorted = [bytes(2), bytes(1, 255), bytes(1), bytes()].toSorted(impl.compare);

			expect(sorted).toEqual([bytes(), bytes(1), bytes(1, 255), bytes(2)]);
		});

		it('respects subarray byteOffset and byteLength', () => {
			const a = viewOf([1, 2, 3], 0x00);
			const b = viewOf([1, 2, 3], 0xff);
			const c = viewOf([1, 2, 4], 0x00);

			expect(impl.compare(a, b)).toBe(0);
			expect(impl.compare(a, c)).toBe(-1);
			expect(impl.compare(c, a)).toBe(1);
		});
	});

	describe('equals', () => {
		it('checks bytewise equality', () => {
			const same = bytes(1, 2, 3);

			expect(impl.equals(same, same)).toBe(true);
			expect(impl.equals(bytes(), bytes())).toBe(true);
			expect(impl.equals(bytes(1, 2, 3), bytes(1, 2, 3))).toBe(true);

			expect(impl.equals(bytes(1, 2, 3), bytes(9, 2, 3))).toBe(false);
			expect(impl.equals(bytes(1, 2, 3), bytes(1, 9, 3))).toBe(false);
			expect(impl.equals(bytes(1, 2, 3), bytes(1, 2, 9))).toBe(false);
			expect(impl.equals(bytes(1, 2), bytes(1, 2, 3))).toBe(false);
			expect(impl.equals(bytes(), bytes(0))).toBe(false);
		});

		it('respects subarray byteOffset and byteLength', () => {
			const a = viewOf([1, 2, 3], 0x00);
			const b = viewOf([1, 2, 3], 0xff);
			const c = viewOf([1, 2, 4], 0x00);

			expect(impl.equals(a, b)).toBe(true);
			expect(impl.equals(a, c)).toBe(false);
		});
	});

	describe('timingSafeEquals', () => {
		it('compares timing-safely, returning false on a length mismatch', () => {
			const same = bytes(1, 2, 3);

			expect(impl.timingSafeEquals(same, same)).toBe(true);
			expect(impl.timingSafeEquals(bytes(), bytes())).toBe(true);
			expect(impl.timingSafeEquals(bytes(1, 2, 3), bytes(1, 2, 3))).toBe(true);

			expect(impl.timingSafeEquals(bytes(1), bytes(1, 2))).toBe(false);
			expect(impl.timingSafeEquals(bytes(1, 2), bytes(1))).toBe(false);
			expect(impl.timingSafeEquals(bytes(), bytes(1))).toBe(false);

			expect(impl.timingSafeEquals(bytes(1, 2, 3), bytes(9, 2, 3))).toBe(false);
			expect(impl.timingSafeEquals(bytes(1, 2, 3), bytes(1, 9, 3))).toBe(false);
			expect(impl.timingSafeEquals(bytes(1, 2, 3), bytes(1, 2, 9))).toBe(false);
		});

		it('respects subarray byteOffset and byteLength', () => {
			const a = viewOf([1, 2, 3], 0x00);
			const b = viewOf([1, 2, 3], 0xff);
			const c = viewOf([1, 2, 4], 0x00);

			expect(impl.timingSafeEquals(a, b)).toBe(true);
			expect(impl.timingSafeEquals(a, c)).toBe(false);
		});
	});

	// #endregion

	// #region concat

	describe('concat', () => {
		it('concatenates to the combined length by default', () => {
			const empty = impl.concat([]);
			expectPlainUint8Array(empty, 0);

			const single = impl.concat([bytes(1, 2)]);
			expectPlainUint8Array(single, 2);
			expect(single).toEqual(bytes(1, 2));

			const multi = impl.concat([bytes(1, 2), bytes(), bytes(3, 4), bytes(5)]);
			expectPlainUint8Array(multi, 5);
			expect(multi).toEqual(bytes(1, 2, 3, 4, 5));
		});

		it('concatenates to exactly the requested size', () => {
			expect(impl.concat([bytes(1, 2), bytes(3, 4)], 4)).toEqual(bytes(1, 2, 3, 4));

			// overflowing contents are truncated, mid-chunk if need be
			expect(impl.concat([bytes(1, 2), bytes(3, 4)], 3)).toEqual(bytes(1, 2, 3));
			expect(impl.concat([bytes(1, 2), bytes(3, 4)], 2)).toEqual(bytes(1, 2));
			expect(impl.concat([bytes(1, 2), bytes(3, 4)], 1)).toEqual(bytes(1));
			expect(impl.concat([bytes(1, 2), bytes(3, 4)], 0)).toEqual(bytes());

			// an underfilled result is zeroed out to the requested size
			const padded = impl.concat([bytes(1, 2)], 4);
			expectPlainUint8Array(padded, 4);
			expect(padded).toEqual(bytes(1, 2, 0, 0));

			const emptySized = impl.concat([], 4);
			expectPlainUint8Array(emptySized, 4);
			expect(emptySized).toEqual(bytes(0, 0, 0, 0));
		});

		it('respects subarray chunks without mutating inputs', () => {
			const a = viewOf([1, 2], 0xaa);
			const b = viewOf([3, 4], 0xbb);

			const result = impl.concat([a, b]);
			expectPlainUint8Array(result, 4);
			expect(result).toEqual(bytes(1, 2, 3, 4));

			result[0] = 99;
			expect(a[0]).toBe(1);
		});
	});

	// #endregion

	// #region utf-8

	describe('encodeUtf8', () => {
		it('encodes strings to plain Uint8Array matching TextEncoder', () => {
			for (const { label, text } of utf8Strings) {
				const encoded = impl.encodeUtf8(text);

				expectPlainUint8Array(encoded);
				expect(encoded, label).toEqual(encoder.encode(text));
			}
		});
	});

	describe('encodeUtf8Into', () => {
		it('writes from start, at an offset, and bounded by length', () => {
			{
				const buf = new Uint8Array(16).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, 'héllo')).toBe(6);
				expect(buf.subarray(0, 6)).toEqual(encoder.encode('héllo'));
				expect(buf[6]).toBe(0xaa);
			}

			{
				const buf = new Uint8Array(16).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, 'héllo', 3)).toBe(6);
				expect(buf.subarray(0, 3)).toEqual(bytes(0xaa, 0xaa, 0xaa));
				expect(buf.subarray(3, 9)).toEqual(encoder.encode('héllo'));
				expect(buf[9]).toBe(0xaa);
			}

			{
				const buf = new Uint8Array(16).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, 'hello', 2, 3)).toBe(3);
				expect(buf.subarray(0, 2)).toEqual(bytes(0xaa, 0xaa));
				expect(buf.subarray(2, 5)).toEqual(encoder.encode('hel'));
				expect(buf[5]).toBe(0xaa);
			}
		});

		it('does not emit partial multi-byte sequences when truncating', () => {
			// 2-byte char in 1 byte
			{
				const buf = new Uint8Array(8).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, 'é', 2, 1)).toBe(0);
				expect(buf.every((b) => b === 0xaa)).toBe(true);
			}

			// 1-byte ASCII + 2-byte char in 2 bytes -> only ASCII written
			{
				const buf = new Uint8Array(8).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, 'aé', 2, 2)).toBe(1);
				expect(buf[2]).toBe(0x61);
				expect(buf[3]).toBe(0xaa);
			}

			// 4-byte emoji in 1, 2, or 3 bytes
			for (const len of [1, 2, 3]) {
				const buf = new Uint8Array(8).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, '\u{1F600}', 1, len), `length ${len}`).toBe(0);
				expect(buf.every((b) => b === 0xaa)).toBe(true);
			}
		});

		it('handles empty strings, end-of-buffer offsets, and lone surrogates', () => {
			{
				const buf = new Uint8Array(4).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, '', 2)).toBe(0);
				expect(impl.encodeUtf8Into(buf, 'hi', 4)).toBe(0);
				expect(buf.every((b) => b === 0xaa)).toBe(true);
			}

			{
				const buf = new Uint8Array(8).fill(0xaa);
				expect(impl.encodeUtf8Into(buf, '\uD800', 1)).toBe(3);
				expect(buf.subarray(1, 4)).toEqual(bytes(0xef, 0xbf, 0xbd));
				expect(buf[0]).toBe(0xaa);
				expect(buf[4]).toBe(0xaa);
			}
		});

		it('respects subarray byteOffset and byteLength on destination', () => {
			const backing = new Uint8Array(12).fill(0xaa);
			const dest = backing.subarray(3, 9);

			expect(impl.encodeUtf8Into(dest, 'héllo', 1)).toBe(5);
			expect(backing.subarray(0, 4)).toEqual(bytes(0xaa, 0xaa, 0xaa, 0xaa));
			expect(backing.subarray(4, 9)).toEqual(encoder.encode('héll'));
			expect(backing.subarray(9)).toEqual(bytes(0xaa, 0xaa, 0xaa));
		});
	});

	describe('decodeUtf8From', () => {
		it('decodes well-formed input', () => {
			for (const { label, bytes: raw, text } of wellFormedUtf8) {
				expect(impl.decodeUtf8From(Uint8Array.from(raw), 0, raw.length), label).toBe(text);
			}
		});

		it('decodes ASCII and non-ASCII across every short-string fast-path length', () => {
			// exercises every branch of Node's unrolled 24-byte `_shortString`, Bun's 24-byte `latin1Slice`
			// path, and portable's 32-byte `_shortString`, plus the transition into the fallback
			for (let len = 0; len <= 36; len++) {
				const text = 'abcdefghijklmnopqrstuvwxyz0123456789'.slice(0, len);
				const encoded = encoder.encode(text);
				expect(impl.decodeUtf8From(encoded, 0, encoded.length), `ascii len ${len}`).toBe(text);
			}

			// non-ASCII at the tail of every length 0..25 ensures no byte is skipped in ASCII checks
			for (let prefix = 0; prefix <= 25; prefix++) {
				const text = `${'a'.repeat(prefix)}é`;
				const encoded = encoder.encode(text);
				expect(impl.decodeUtf8From(encoded, 0, encoded.length), `prefix ${prefix}`).toBe(text);
			}
		});

		it('rejects malformed input', () => {
			for (const { label, bytes: raw } of malformedUtf8) {
				expect(() => impl.decodeUtf8From(Uint8Array.from(raw), 0, raw.length), label).toThrow(TypeError);
			}
		});

		it('rejects an invalid byte at every position of short strings', () => {
			for (let length = 1; length <= 36; length++) {
				for (let index = 0; index < length; index++) {
					const input = new Uint8Array(length).fill(0x61);
					input[index] = 0x80;

					expect(() => impl.decodeUtf8From(input), `${index} of ${length}`).toThrow(TypeError);
				}
			}
		});

		it('decodes and validates only the requested range', () => {
			const buf = bytes(0xff, 0x61, 0x62, 0xff);

			expect(impl.decodeUtf8From(buf, 1, 2)).toBe('ab');
			expect(() => impl.decodeUtf8From(buf, 0, 3)).toThrow(TypeError);
		});

		it('defaults offset to 0 and length to the remainder', () => {
			const buf = bytes(0x61, 0x62, 0x63);

			expect(impl.decodeUtf8From(buf)).toBe('abc');
			expect(impl.decodeUtf8From(buf, 1)).toBe('bc');
			expect(impl.decodeUtf8From(buf, 3)).toBe('');
		});

		it('respects subarray byteOffset and byteLength', () => {
			// invalid 0xff sentinels outside the view must not bleed in
			const view = viewOf([0x61, 0x62, 0xc3, 0xa9], 0xff);

			expect(impl.decodeUtf8From(view)).toBe('abé');
			expect(impl.decodeUtf8From(view, 1)).toBe('bé');
			expect(impl.decodeUtf8From(view, 1, 3)).toBe('bé');
			expect(impl.decodeUtf8From(view, 0, 2)).toBe('ab');
		});
	});

	describe('getUtf8Length', () => {
		it('matches TextEncoder byte length', () => {
			for (const { label, text } of utf8Strings) {
				expect(impl.getUtf8Length(text), label).toBe(encoder.encode(text).length);
			}
		});
	});

	describe('isUtf8LengthInRange', () => {
		it('checks inclusive bounds across utf-8 strings', () => {
			for (const { label, text } of utf8Strings) {
				const length = encoder.encode(text).length;

				expect(impl.isUtf8LengthInRange(text, length, length), label).toBe(true);
				expect(impl.isUtf8LengthInRange(text, 0, length), label).toBe(true);
				expect(impl.isUtf8LengthInRange(text, length + 1, length + 4), label).toBe(false);

				if (length > 0) {
					expect(impl.isUtf8LengthInRange(text, 0, length - 1), label).toBe(false);
				}
			}
		});

		it('handles fast paths, early exits, and degenerate ranges', () => {
			// `len * 3 < min` fast reject
			expect(impl.isUtf8LengthInRange('ab', 7, 20)).toBe(false);
			// `len >= min && len * 3 <= max` fast accept
			expect(impl.isUtf8LengthInRange('héllo', 5, 15)).toBe(true);
			// early exit mid-string when exceeding max
			expect(impl.isUtf8LengthInRange(`${'é'.repeat(20)}abc`, 0, 10)).toBe(false);
			// degenerate bounds
			expect(impl.isUtf8LengthInRange('', 0, 0)).toBe(true);
			expect(impl.isUtf8LengthInRange('', 0, -1)).toBe(false);
			expect(impl.isUtf8LengthInRange('a', 2, 1)).toBe(false);
		});
	});

	// #endregion

	// #region sha-256

	describe('toSha256', () => {
		it('matches known vectors and returns a plain Uint8Array', async () => {
			for (const { label, input, digest } of sha256Vectors) {
				const result = await impl.toSha256(input);

				expectPlainUint8Array(result, 32);
				expect(toHex(result), label).toBe(digest);
			}
		});

		it('matches node:crypto across representative lengths and offset views', async () => {
			const data = new Uint8Array(1024);
			for (let idx = 0; idx < data.length; idx++) {
				data[idx] = (idx * 131 + 7) & 0xff;
			}

			for (const len of [0, 1, 55, 56, 63, 64, 65, 128, 191, 192, 193, 1000]) {
				const slice = data.subarray(0, len);
				const result = await impl.toSha256(slice);
				expectPlainUint8Array(result, 32);
				expect(toHex(result), `length ${len}`).toBe(sha256Expected(slice));
			}

			const view = viewOf(data.subarray(13, 250), 0xff);
			expect(toHex(await impl.toSha256(view))).toBe(sha256Expected(view));
		});
	});

	describe('toSha256Sync', () => {
		it('matches known vectors and returns a plain Uint8Array', () => {
			for (const { label, input, digest } of sha256Vectors) {
				const result = impl.toSha256Sync(input);

				expectPlainUint8Array(result, 32);
				expect(toHex(result), label).toBe(digest);
			}
		});

		it('matches node:crypto across block boundaries and native threshold', () => {
			const data = new Uint8Array(1100);
			for (let idx = 0; idx < data.length; idx++) {
				data[idx] = (idx * 131 + 7) & 0xff;
			}

			for (let len = 0; len <= data.length; len++) {
				const slice = data.subarray(0, len);
				const result = impl.toSha256Sync(slice);
				expect(toHex(result), `length ${len}`).toBe(sha256Expected(slice));
			}

			expectPlainUint8Array(impl.toSha256Sync(data), 32);
		});

		it('hashes views at an offset into a larger buffer', () => {
			const data = new Uint8Array(300);
			for (let idx = 0; idx < data.length; idx++) {
				data[idx] = idx & 0xff;
			}

			const view = data.subarray(13, 250);
			expect(toHex(impl.toSha256Sync(view))).toBe(sha256Expected(view));
		});

		it('handles a shorter message after a longer one without leaking scratch state', () => {
			const long = new Uint8Array(1000).fill(0xff);
			const short = encoder.encode('com.example.record/self');

			impl.toSha256Sync(long);
			expect(toHex(impl.toSha256Sync(short))).toBe(sha256Expected(short));
		});

		it('returns a digest that is not overwritten by later calls', () => {
			const first = impl.toSha256Sync(bytes(1));
			const snapshot = toHex(first);

			impl.toSha256Sync(bytes(2));
			expect(toHex(first)).toBe(snapshot);
		});
	});

	// #endregion

	// #region randomBytes

	describe('randomBytes', () => {
		it('returns a plain Uint8Array of the requested size with distinct random bytes', () => {
			for (const size of [0, 1, 16, 32]) {
				expectPlainUint8Array(impl.randomBytes(size), size);
			}

			const a = impl.randomBytes(32);
			const b = impl.randomBytes(32);

			expect(impl.equals(a, b)).toBe(false);
			expect(a.some((x) => x !== 0)).toBe(true);
		});
	});

	// #endregion
});
