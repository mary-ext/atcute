import * as CID from '@atcute/cid';
import { fromBase16, toBase16 } from '@atcute/multibase';
import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { CID_LINK_VECTOR, VECTORS } from './_test-util/vectors.ts';
import { decode, decodeFirst, encode, fromBytes, toBytes } from './index.ts';

const DIGEST = 'e52dfa0d13eaed2d1630ce286b9a245d132dd3f0927ba96a5e7b5a20e2aefb21';

it.each(VECTORS)('decodes %j', (value, encoded) => {
	expect(decode(fromBase16(encoded))).toEqual(value);
});

it('decodes cid-links', () => {
	const [cid, encoded] = CID_LINK_VECTOR;

	expect(CID.toString(CID.fromCidLink(decode(fromBase16(encoded))))).toBe(cid);
});

it.each([
	// truncated input
	['empty input', '', /unexpected end of input/],
	['a truncated argument', '1a0001', /unexpected end of input/],
	['a truncated float', 'fb00', /unexpected end of input/],
	['a truncated string', '6361', /unexpected end of input/],
	['a truncated byte string', '4201', /unexpected end of input/],
	['an array with missing elements', '8301', /unexpected end of input/],
	['a map with missing entries', 'a2616101', /unexpected end of input/],
	['a map with a missing value', 'a16161', /unexpected end of input/],
	// must not allocate 16 million elements first
	['an array longer than the input', '9a00ffffff', /unexpected end of input/],

	// several encodings of one value
	['a 1-byte argument below 24', '1817', /non-canonical argument/],
	['a 2-byte argument below 2^8', '1900ff', /non-canonical argument/],
	['a 4-byte argument below 2^16', '1a0000ffff', /non-canonical argument/],
	['an 8-byte argument below 2^32', '1b00000000ffffffff', /non-canonical argument/],
	['a non-canonical string length', '780161', /non-canonical argument/],
	['an indefinite-length byte string', '5f4101ff', /invalid argument encoding/],
	['an indefinite-length string', '7f6161ff', /invalid argument encoding/],
	['an indefinite-length array', '9f01ff', /invalid argument encoding/],
	['an indefinite-length map', 'bf616101ff', /invalid argument encoding/],
	['a half-precision float', 'f93c00', /invalid simple value/],
	['a single-precision float', 'fa47c35000', /invalid simple value/],

	// values outside the data model
	['undefined', 'f7', /invalid simple value/],
	['an unassigned simple value', 'f0', /invalid simple value/],
	['NaN', 'fb7ff8000000000000', /NaN and Infinity/],
	['Infinity', 'fb7ff0000000000000', /NaN and Infinity/],
	['-Infinity', 'fbfff0000000000000', /NaN and Infinity/],
	['2^53', '1b0020000000000000', /safe integer range/],
	['-(2^53)', '3b001fffffffffffff', /safe integer range/],
	['a date tag', 'c074323031332d30332d32315432303a30343a30305a', /unsupported tag/],
	['a bignum tag', 'c249010000000000000000', /unsupported tag/],

	// maps
	['integer map keys', 'a10102', /only have string keys/],
	['map keys out of order', 'a262626201616102', /canonical order/],
	['a shorter map key after two valid ones', 'a361610162626202616303', /canonical order/],
	['duplicate map keys', 'a2616101616102', /canonical order/],
	['map keys ordered by their UTF-16 length', 'a262c3a90162616102', /canonical order/],

	// malformed UTF-8
	['a string which is not UTF-8', '6197', TypeError],
	['a nested string which is not UTF-8', 'a161616197', TypeError],
	// decoding these to U+FFFD would drop the first value
	['map keys which are not UTF-8', 'a2619701619802', TypeError],

	// cid-links: tag 42, then a byte string with a 0x00 prefix
	['a cid-link holding a string', 'd82a6161', /to be type 2/],
	['a cid-link without its prefix', `d82a582401711220${DIGEST}`, /invalid binary cid/],
	['a cid-link with another prefix', `d82a58250101711220${DIGEST}`, /invalid binary cid/],
	['a cid-link with a truncated digest', `d82a58240001711220${DIGEST.slice(2)}`, /invalid binary cid/],
	['a cid-link with trailing bytes', `d82a58260001711220${DIGEST}00`, /invalid binary cid/],
	['a cid-link with a CIDv0', `d82a58250000711220${DIGEST}`, /cid version/],
	['a cid-link with an unsupported codec', `d82a58250001701220${DIGEST}`, /cid codec/],
	['a cid-link with an unsupported hash', `d82a58250001711320${DIGEST}`, /digest codec/],
	['a cid-link with another digest size', `d82a5825000171121f${DIGEST}`, /digest size/],
])('rejects %s', (_name, encoded, error) => {
	expect(() => decode(fromBase16(encoded))).toThrow(error);
});

it('rejects trailing data', () => {
	expect(() => decode(fromBase16('0101'))).toThrow(/remainder/);
});

it('decodes deeply nested values without recursing', () => {
	const depth = 100_000;
	const encoded = new Uint8Array(depth + 1).fill(0x81);
	encoded[depth] = 0x80;

	let value = decode(encoded);
	let levels = 0;
	while (value.length > 0) {
		value = value[0];
		levels++;
	}

	expect(levels).toBe(depth);
});

it('sets __proto__ as an own property', () => {
	// {"__proto__": {"polluted": true}}
	const value = decode(fromBase16('a1695f5f70726f746f5f5fa168706f6c6c75746564f5'));

	expect(Object.keys(value)).toEqual(['__proto__']);
	expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
	expect(value.polluted).toBeUndefined();
});

describe('decodeFirst', () => {
	it('returns the remaining input', () => {
		const [first, remainder] = decodeFirst(concat([encode({ foo: true }), encode({ bar: false })]));
		expect(first).toEqual({ foo: true });

		const [second, end] = decodeFirst(remainder);
		expect(second).toEqual({ bar: false });
		expect(end).toHaveLength(0);
	});
});

describe('buffer retention', () => {
	it('copies small byte strings and cid-links out of large inputs', () => {
		const encoded = encode({
			bytes: toBytes(Uint8Array.of(1, 2, 3)),
			link: CID.toCidLink(CID.fromDigest(CID.CODEC_DCBOR, fromBase16(DIGEST))),
		});

		const backing = new Uint8Array(8192);
		backing.set(encoded, 1024);

		const decoded = decode(backing.subarray(1024, 1024 + encoded.length));
		const bytes = fromBytes(decoded.bytes);
		const cid = CID.fromCidLink(decoded.link);

		expect(toBase16(bytes)).toBe('010203');
		expect(bytes.buffer.byteLength).toBe(3);
		expect(toBase16(cid.digest.contents)).toBe(DIGEST);
		expect(cid.bytes.buffer.byteLength).toBeLessThanOrEqual(37);
	});

	it('keeps large byte strings zero-copy', () => {
		const encoded = new Uint8Array(encode(toBytes(new Uint8Array(4096))));

		expect(fromBytes(decode(encoded)).buffer).toBe(encoded.buffer);
	});
});
