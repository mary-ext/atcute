import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { encodeUtf8, toSha256 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import keyHeights from '../_test-util/fixtures/key-heights.json' with { type: 'json' };
import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import { assertMstKey, decodeMstKey, encodeKey, getKeyHeight, isMstKey, parseMstKey } from './key.ts';

// reference implementation, counting 2-bit chunks bytewise via WebCrypto SHA-256
const referenceHeight = async (key: string): Promise<number> => {
	const hash = await toSha256(encodeUtf8(key));

	let lz = 0;
	for (const byte of hash) {
		if (byte < 64) {
			lz++;
		}
		if (byte < 16) {
			lz++;
		}
		if (byte < 4) {
			lz++;
		}

		if (byte === 0) {
			lz++;
		} else {
			break;
		}
	}

	return lz;
};

describe('encodeKey', () => {
	it('encodes ASCII and falls back to UTF-8', () => {
		expect(encodeKey('app.bsky.feed.post/3ka000')).toEqual(
			new TextEncoder().encode('app.bsky.feed.post/3ka000'),
		);
		expect(encodeKey('a/ü€😀')).toEqual(new TextEncoder().encode('a/ü€😀'));
	});
});

describe('getKeyHeight', () => {
	it.each(keyHeights)('matches the interop height for $key', ({ key, height }) => {
		expect(getKeyHeight(key)).toBe(height);
	});

	it('matches a bytewise reference', async () => {
		for (let idx = 0; idx < 1_000; idx++) {
			const key = `com.example.record/${idx.toString(36)}`;
			expect(getKeyHeight(key), key).toBe(await referenceHeight(key));
		}
	});
});

describe('isMstKey / assertMstKey / parseMstKey', () => {
	it.each([
		'a/b',
		'coll/3jui7kd54zh2y',
		'coll/self',
		'coll/example.com',
		'com.example/rkey',
		'coll/~1.2-3_',
		'coll/dHJ1ZQ',
		'coll/pre:fix',
		'coll/_',
		'com.example_~.:-/rkey_~.:-',
		// the longest key allowed
		`a/${'b'.repeat(1022)}`,
	])('accepts %j', (key) => {
		expect(isMstKey(key)).toBe(true);
		expect(() => assertMstKey(key)).not.toThrow();
	});

	it.each([
		'',
		'asdf',
		'nested/collection/asdf',
		'coll/',
		'/rkey',
		'coll/jalapeñoA',
		'coll/coöperative',
		'coll/abc💩',
		'coll/key$',
		'coll/key%',
		'coll/key(',
		'coll/key)',
		'coll/key+',
		'coll/key=',
		'coll/@handle',
		'coll/any space',
		'coll/#extra',
		'coll/number[3]',
		'coll/dHJ1ZQ==',
		'coll/"quote"',
		`a/${'b'.repeat(1023)}`,
	])('rejects %j', (key) => {
		expect(isMstKey(key)).toBe(false);
		expect(() => assertMstKey(key)).toThrow(InvalidMstKeyError);
	});

	it('splits validated keys into collection and rkey', () => {
		expect(parseMstKey('app.bsky.feed.post/3k2yihcrp6f2c')).toEqual({
			collection: 'app.bsky.feed.post',
			rkey: '3k2yihcrp6f2c',
		});
	});
});

describe('decodeMstKey', () => {
	const value = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ a: 1 })));

	it('rejects non-ASCII suffix bytes without UTF-8 byte/code-unit desync', () => {
		expect(() =>
			decodeMstKey('', {
				p: 0,
				k: CBOR.toBytes(new Uint8Array([0x61, 0x2f, 0xc3, 0xbc])),
				v: value,
				t: null,
			}),
		).toThrow(InvalidMstKeyError);
	});

	it('rejects out-of-range prefix lengths, suboptimal compaction, and unsorted keys', () => {
		expect(() => decodeMstKey('a/b', { p: -1, k: CBOR.toBytes(encodeUtf8('c')), v: value, t: null })).toThrow(
			InvalidMstNodeError,
		);

		expect(() =>
			decodeMstKey('a/b', { p: 1.5, k: CBOR.toBytes(encodeUtf8('c')), v: value, t: null }),
		).toThrow(InvalidMstNodeError);

		expect(() =>
			decodeMstKey('a/b', { p: 0, k: CBOR.toBytes(encodeUtf8('a/c')), v: value, t: null }),
		).toThrow(InvalidMstNodeError);

		expect(() => decodeMstKey('a/z', { p: 2, k: CBOR.toBytes(encodeUtf8('a')), v: value, t: null })).toThrow(
			InvalidMstNodeError,
		);
	});
});
