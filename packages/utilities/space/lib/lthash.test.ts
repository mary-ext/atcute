import { toBase16 } from '@atcute/multibase';

import { describe, expect, it } from 'vitest';

import { SpaceRepoVerificationError } from './errors.ts';
import { blake3Xof } from './internal/blake3.ts';
import {
	EMPTY_SPACE_REPO_HASH,
	LTHASH_STATE_BYTES,
	LtHash,
	formatRecordPath,
	formatSetHashElement,
	parseRecordPath,
} from './lthash.ts';

const ZEROS = new Uint8Array(LTHASH_STATE_BYTES);

// official BLAKE3 test vector input generator
const makeBlake3Input = (len: number): Uint8Array => {
	const buf = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		buf[i] = i % 251;
	}
	return buf;
};

describe('blake3Xof', () => {
	// official BLAKE3 test vectors (https://github.com/BLAKE3-team/BLAKE3/blob/master/test_vectors/test_vectors.json)
	it('matches official BLAKE3 test vectors for 0, 1, 64, 1024, 1025, 2048, 2049, 3072, and 4097 bytes', () => {
		expect(toBase16(blake3Xof(makeBlake3Input(0), 32))).toBe(
			'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(1), 32))).toBe(
			'2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(64), 32))).toBe(
			'4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(1024), 32))).toBe(
			'42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(1025), 32))).toBe(
			'd00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(2048), 32))).toBe(
			'e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(2049), 32))).toBe(
			'5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(3072), 32))).toBe(
			'b98cb0ff3623be03326b373de6b9095218513e64f1ee2edd2525c7ad1e5cffd2',
		);
		expect(toBase16(blake3Xof(makeBlake3Input(4097), 32))).toBe(
			'9b4052b38f1c5fc8b1f9ff7ac7b27cd242487b3d890d15c96a1c25b8aa0fb995',
		);
	});
});

describe('LtHash', () => {
	it('starts as 2048 zero bytes, including from nullish state', () => {
		for (const hash of [new LtHash(), new LtHash(null), new LtHash(undefined), LtHash.empty()]) {
			expect(hash.state()).toEqual(ZEROS);
			expect(hash.isEmpty()).toBe(true);
			expect(hash.digestSync()).toEqual(EMPTY_SPACE_REPO_HASH);
		}
	});

	it('returns to zero state when an element is added then removed', () => {
		const hash = new LtHash().add('a');
		expect(hash.state()).not.toEqual(ZEROS);
		expect(hash.remove('a').state()).toEqual(ZEROS);
		expect(hash.isEmpty()).toBe(true);
		expect(hash.matchesDigest(EMPTY_SPACE_REPO_HASH)).toBe(true);
		expect(hash.add('x').matchesDigest(EMPTY_SPACE_REPO_HASH)).toBe(false);
	});

	it('is order-independent', async () => {
		const a = new LtHash().add('a').add('b');
		const b = new LtHash().add('b').add('a');
		expect(a.equals(b)).toBe(true);
		expect(a.digestSync()).toEqual(b.digestSync());
		expect(await a.digest()).toEqual(a.digestSync());
	});

	it('distinguishes different elements and is a multiset', () => {
		expect(new LtHash().add('a').equals(new LtHash().add('b'))).toBe(false);

		const hash = new LtHash().add('a').add('a');
		expect(hash.isEmpty()).toBe(false);
		expect(hash.remove('a').equals(new LtHash().add('a'))).toBe(true);
	});

	it('resumes from persisted state and clones without aliasing', () => {
		const state = new Uint8Array(LTHASH_STATE_BYTES);
		state[0] = 0xff;
		const hash = LtHash.fromState(state);
		state[0] = 0x00;
		expect(hash.state()[0]).toBe(0xff);

		const copy = hash.state();
		copy[0] = copy[0]! ^ 0xff;
		expect(hash.state()[0]).toBe(0xff);

		const cloned = hash.clone();
		cloned.add('x');
		expect(cloned.equals(hash)).toBe(false);
	});

	it('rejects state of the wrong length', () => {
		expect(() => new LtHash(new Uint8Array(32))).toThrow(
			new TypeError('LtHash state must be 2048 bytes, got 32'),
		);
	});

	it('matches upstream golden test vector', () => {
		const hash = new LtHash().add('one').add('two');
		expect(toBase16(hash.digestSync())).toBe(
			'ae05cb6d224379d9710c290c8529945c5b0e0fde9ead30b9699057ce701c63e7',
		);
	});

	it('applies record ops (create, update, delete)', () => {
		const cid1 = 'bafyreidefdycgbfy3oglcb6ism3eqhyp5llsrpzxjsuac2gsy4mtrtx244';
		const cid2 = 'bafyreidpw4cbv6gr4ukh33z23pvvrpr3wi4gnpmi4doamlsl3sa4rgri2a';

		const hash = new LtHash().applyOps([
			{ collection: 'app.bsky.feed.post', rkey: '1', cid: cid1, prev: null },
			{ collection: 'app.bsky.feed.post', rkey: '1', cid: cid2, prev: cid1 },
			{ collection: 'app.bsky.feed.post', rkey: '1', cid: null, prev: cid2 },
		]);

		expect(hash.isEmpty()).toBe(true);
		expect(hash.matchesDigest(EMPTY_SPACE_REPO_HASH)).toBe(true);
		expect(hash.add('x').matchesDigest(EMPTY_SPACE_REPO_HASH)).toBe(false);
	});
});

describe('record paths', () => {
	it('formats and parses valid record paths', () => {
		const path = formatRecordPath('app.bsky.feed.post', '3kbcq3p7ad400');
		expect(path).toBe('app.bsky.feed.post/3kbcq3p7ad400');
		expect(parseRecordPath(path)).toEqual({ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad400' });
		expect(formatSetHashElement('app.bsky.feed.post', '1', 'bafy123')).toBe('app.bsky.feed.post/1/bafy123');
	});

	it('rejects malformed record paths', () => {
		expect(() => parseRecordPath('no-slash')).toThrow(SpaceRepoVerificationError);
		expect(() => parseRecordPath('a/b/c')).toThrow(SpaceRepoVerificationError);
		expect(() => parseRecordPath('not-an-nsid/1')).toThrow(SpaceRepoVerificationError);
		expect(() => parseRecordPath('app.bsky.feed.post/..')).toThrow(SpaceRepoVerificationError);
	});
});
