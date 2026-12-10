import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { encodeUtf8, toSha256 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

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
	it('matches known interop test vector heights', () => {
		expect(getKeyHeight('')).toBe(0);
		expect(getKeyHeight('asdf')).toBe(0);
		expect(getKeyHeight('blue')).toBe(1);
		expect(getKeyHeight('2653ae71')).toBe(0);
		expect(getKeyHeight('88bfafc7')).toBe(2);
		expect(getKeyHeight('2a92d355')).toBe(4);
		expect(getKeyHeight('884976f5')).toBe(6);
		expect(getKeyHeight('app.bsky.feed.post/454397e440ec')).toBe(4);
		expect(getKeyHeight('app.bsky.feed.post/9adeb165882c')).toBe(8);
	});

	it('matches a bytewise reference', async () => {
		for (let idx = 0; idx < 1_000; idx++) {
			const key = `com.example.record/${idx.toString(36)}`;
			expect(getKeyHeight(key), key).toBe(await referenceHeight(key));
		}
	});
});

describe('isMstKey / assertMstKey / parseMstKey', () => {
	it('validates legal and illegal MST keys', () => {
		expect(isMstKey('a/b')).toBe(true);
		expect(isMstKey('app.bsky.feed.post/3k2yihcrp6f2c')).toBe(true);
		expect(isMstKey('com.example_~.:-/rkey_~.:-')).toBe(true);

		expect(isMstKey('')).toBe(false);
		expect(isMstKey('ab')).toBe(false);
		expect(isMstKey('a/')).toBe(false);
		expect(isMstKey('/b')).toBe(false);
		expect(isMstKey('a/b/c')).toBe(false);
		expect(isMstKey('a/b c')).toBe(false);
		expect(isMstKey('a/ü')).toBe(false);
		expect(isMstKey(`a/${'b'.repeat(1023)}`)).toBe(false);

		expect(() => assertMstKey('a/b')).not.toThrow();
		expect(() => assertMstKey('invalid')).toThrow(InvalidMstKeyError);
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
