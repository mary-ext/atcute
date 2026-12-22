import * as CID from '@atcute/cid';
import { toBase16 } from '@atcute/multibase';
import { compare, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { CID_LINK_VECTOR, VECTORS } from './_test-util/vectors.ts';
import { decode, encode, toBytes } from './index.ts';

const canonicalOrder = (keys: string[]): string[] => {
	return keys.toSorted((a, b) => {
		const [bytesA, bytesB] = [encodeUtf8(a), encodeUtf8(b)];
		return bytesA.length - bytesB.length || compare(bytesA, bytesB);
	});
};

it.each(VECTORS)('encodes %j', (value, encoded) => {
	expect(toBase16(encode(value))).toBe(encoded);
});

it.each([
	['NaN', NaN],
	['Infinity', Infinity],
	['-Infinity', -Infinity],
	['an integer above the safe range', Number.MAX_SAFE_INTEGER + 1],
	['an integer below the safe range', Number.MIN_SAFE_INTEGER - 1],
	['undefined', undefined],
	['undefined in an array', [undefined]],
	['a bigint', 1n],
	['a function', () => {}],
	['a Map', new Map([[1, 2]])],
	['a Date', new Date(0)],
	['a Uint8Array not wrapped in bytes', new Uint8Array(1)],
	['a cid-link holding a number', { $link: 123 }],
	['a cid-link holding a bogus CID', { $link: '.' }],
	['bytes holding a number', { $bytes: 123 }],
	['bytes holding malformed base64', { $bytes: '!' }],
])('throws on %s', (_name, value) => {
	expect(() => encode(value)).toThrow();
});

it('omits undefined properties', () => {
	expect(encode({ a: undefined, b: 1 })).toEqual(encode({ b: 1 }));
});

it('encodes bytes and cid-links, wrapped or in their JSON form', () => {
	const [link, encodedLink] = CID_LINK_VECTOR;

	expect(toBase16(encode(CID.toCidLink(CID.fromString(link))))).toBe(encodedLink);
	expect(toBase16(encode({ $link: link }))).toBe(encodedLink);

	expect(toBase16(encode(toBytes(Uint8Array.of(1, 2, 3, 4))))).toBe('4401020304');
	expect(toBase16(encode({ $bytes: 'AQIDBA' }))).toBe('4401020304');
	expect(toBase16(encode({ $bytes: 'AQIDBA==' }))).toBe('4401020304');
});

it('sizes the output exactly for large strings', () => {
	const encoded = encode('🙂'.repeat(32_768));

	expect(encoded.buffer.byteLength).toBe(encoded.byteLength);
});

it('encodes values spanning several internal buffers', () => {
	const value = Array.from({ length: 300 }, (_, i) => ({ id: i, text: 'é'.repeat(i) }));

	expect(decode(encode(value))).toEqual(value);
});

describe('map key order', () => {
	// wide maps switch to another sort
	it.each([
		['narrow ASCII', 20, (i: number) => `key-${'x'.repeat(i % 5)}${i}`],
		['wide ASCII', 128, (i: number) => `key-${'x'.repeat(i % 5)}${i}`],
		['narrow non-ASCII', 20, (i: number) => `${i % 3 ? 'key' : 'é'}-${'x'.repeat(i % 5)}${i}`],
		['wide non-ASCII', 128, (i: number) => `${i % 3 ? 'key' : 'é'}-${'x'.repeat(i % 5)}${i}`],
	])('is canonical for %s maps', (_name, size, createKey) => {
		// 7 is coprime with both sizes, so this shuffles the keys
		const keys = Array.from({ length: size }, (_, i) => createKey((i * 7) % size));
		const object = Object.fromEntries(keys.map((key, i) => [key, i]));

		// the decoder rejects any other order, and keeps the one it reads
		const decoded = decode(encode(object));

		expect(Object.keys(decoded)).toEqual(canonicalOrder(keys));
		expect(decoded).toEqual(object);
	});

	it('is canonical for keys which sort differently in UTF-16', () => {
		// all are 4 bytes long
		const keys = ['😀', '𐀀', '￠a', '水a', 'a水', 'éé', 'éab', 'aéb', 'abé', 'abcd'];

		expect(Object.keys(decode(encode(Object.fromEntries(keys.map((key) => [key, 0])))))).toEqual(
			canonicalOrder(keys),
		);
	});
});
