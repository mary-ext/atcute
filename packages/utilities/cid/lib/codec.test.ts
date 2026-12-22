import { fromBase16, toBase16 } from '@atcute/multibase';
import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import {
	CODEC_DCBOR,
	CODEC_RAW,
	create,
	createSync,
	decode,
	decodeFirst,
	equals,
	fromBinary,
	fromDigest,
	fromString,
	toBinary,
	toString,
} from './codec.ts';

const DIGEST = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

// sha-256 of `abc`, which is a test vector in FIPS 180-2
const VECTORS = [
	[CODEC_DCBOR, 'bafyreif2pall7dybz7vecqka3zo24irdwabwdi4wc55jznaq75q7eaavvu', `01711220${DIGEST}`],
	[CODEC_RAW, 'bafkreif2pall7dybz7vecqka3zo24irdwabwdi4wc55jznaq75q7eaavvu', `01551220${DIGEST}`],
] as const;

describe.each(VECTORS)('codec 0x%x', (codec, string, bytes) => {
	it('creates CIDs', async () => {
		const cid = createSync(codec, encodeUtf8('abc'));

		expect(cid).toEqual({
			version: 1,
			codec,
			digest: { codec: 0x12, contents: fromBase16(DIGEST) },
			bytes: fromBase16(bytes),
		});
		expect(await create(codec, encodeUtf8('abc'))).toEqual(cid);
		expect(fromDigest(codec, fromBase16(DIGEST))).toEqual(cid);
	});

	it('converts between the string, byte, and binary forms', () => {
		const cid = decode(fromBase16(bytes));

		expect(toString(cid)).toBe(string);
		expect(fromString(string)).toEqual(cid);

		expect(toBase16(toBinary(cid))).toBe(`00${bytes}`);
		expect(fromBinary(fromBase16(`00${bytes}`))).toEqual(cid);
	});
});

describe('fromString', () => {
	it.each([
		['CIDv0', 'QmdfTbBqBPQ7VNxZEYEj14VmRuZBkqFbiwReogJgS1zR1n'],
		['CID with an empty digest', 'bafyreaa'],
		['string with another multibase prefix', `z${VECTORS[0][1].slice(1)}`],
		['uppercase string', VECTORS[0][1].toUpperCase()],
		['string with characters outside of base32', `${VECTORS[0][1].slice(0, -1)}1`],
		['string with non-canonical trailing bits', `${VECTORS[0][1].slice(0, -1)}v`],
	])('rejects a %s', (_name, input) => {
		expect(() => fromString(input)).toThrow(SyntaxError);
	});
});

describe('decode', () => {
	it.each([
		['truncated input', `01711220${DIGEST.slice(2)}`, /too short/],
		['an empty digest', '01711200', /too short/],
		['trailing bytes', `01711220${DIGEST}00`, /remainder/],
		['another version', `02711220${DIGEST}`, /version/],
		['an unsupported codec', `01701220${DIGEST}`, /codec \(got 0x70\)/],
		['an unsupported hash', `01711320${DIGEST}`, /digest codec \(got 0x13\)/],
		['another digest size', `0171121f${DIGEST}`, /digest size/],
	])('rejects %s', (_name, bytes, error) => {
		expect(() => decode(fromBase16(bytes))).toThrow(error);
	});
});

it('decodeFirst returns the remaining input', () => {
	const [cid, remainder] = decodeFirst(fromBase16(`${VECTORS[0][2]}f00d`));

	expect(toString(cid)).toBe(VECTORS[0][1]);
	expect(toBase16(remainder)).toBe('f00d');
});

it.each([
	['a missing prefix', VECTORS[0][2]],
	['another prefix', `01${VECTORS[0][2]}`],
	['trailing bytes', `00${VECTORS[0][2]}00`],
])('fromBinary rejects %s', (_name, bytes) => {
	expect(() => fromBinary(fromBase16(bytes))).toThrow(SyntaxError);
});

it('fromDigest rejects digests of another length', () => {
	expect(() => fromDigest(CODEC_RAW, new Uint8Array(31))).toThrow(RangeError);
});

it('equals compares the entire CID', () => {
	const [dcbor, raw] = VECTORS.map(([, string]) => fromString(string));

	expect(equals(dcbor!, fromString(VECTORS[0][1]))).toBe(true);
	expect(equals(dcbor!, raw!)).toBe(false);
});
