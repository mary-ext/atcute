import { describe, expect, it } from 'vitest';

import { isCid } from './cid.ts';

describe('cid validation', () => {
	it('validates cid', () => {
		const validCases = [
			// examples from https://docs.ipfs.tech/concepts/content-addressing
			'bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',

			// https://github.com/ipfs-shipyard/is-ipfs/blob/master/test/test-cid.spec.ts
			// 'zdj7WWeQ43G6JJvLWQWZpyHuAMq6uYWRjkBXFad11vE2LHhQ7',
			// 'bafybeie5gq4jxvzmsym6hjlwxej4rwdoxt7wadqvmmwbqi7r27fclha2va',

			// more contrived examples
			// 'mBcDxtdWx0aWhhc2g+',
			// 'z7x3CtScH765HvShXT',
			// 'zdj7WhuEjrB52m1BisYCtmjH1hSKa7yZ3jEZ9JcXaFRD51wVz',
			// '7134036155352661643226414134664076',
			// 'f017012202c5f688262e0ece8569aa6f94d60aad55ca8d9d83734e4a7430d0cff6588ec2b',
		];
		for (const case_ of validCases) {
			expect(isCid(case_), case_).toBe(true);
		}

		const invalidCases = [
			'example.com',
			'https://example.com',
			'cid:bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
			'.',
			'12345',

			// whitespace
			' bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
			'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi ',
			'bafybe igdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',

			// old CIDv0 not supported
			'QmbWqxBEKC3P8tqsKc98xmWNzrzDtRLMiMPL8wBuTGsMnR',

			// https://github.com/ipfs-shipyard/is-ipfs/blob/master/test/test-cid.spec.ts
			'noop',
		];
		for (const case_ of invalidCases) {
			expect(isCid(case_), case_).toBe(false);
		}
	});

	it('rejects non-canonical base32', () => {
		const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

		const cids = [
			// dag-cbor
			'bafyreico42svous36k4edzyb7cbqopohqsw6qt3scycmq32hsaecvh4qoa',
			'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm',
			// raw
			'bafkreid6kzv5nscpk34asjm2w7a36zwhao67g7tkvnyv3v4jgyyw3c3pde',
		];

		for (const cid of cids) {
			expect(isCid(cid), cid).toBe(true);

			for (const char of ALPHABET) {
				const value = ALPHABET.indexOf(char);

				// the 8th character carries the multihash length's last 2 bits, which are always 0
				{
					const input = cid.slice(0, 7) + char + cid.slice(8);
					expect(isCid(input), input).toBe(value < 8);
				}

				// the last character carries 3 bits of the digest, then 2 bits of padding that must be 0;
				// @atproto/lexicon's CID parsing rejects it otherwise
				{
					const input = cid.slice(0, 58) + char;
					expect(isCid(input), input).toBe(value % 4 === 0);
				}
			}
		}
	});
});
