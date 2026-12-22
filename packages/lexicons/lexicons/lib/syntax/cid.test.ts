import { describe, expect, it } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import { isCid } from './cid.ts';

describe('isCid()', () => {
	testSyntax({
		is: isCid,
		valid: ['bafyreigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'],
		invalid: [
			...readVectors('cid_syntax_invalid'),
			// only the CIDs described by https://dasl.ing/cid.html are supported, which these aren't: they
			// use other codecs (e.g. dag-pb) or multibases
			...readVectors('cid_syntax_valid'),
		],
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

				// the last character carries 3 bits of the digest, then 2 bits of padding that must be 0
				{
					const input = cid.slice(0, 58) + char;
					expect(isCid(input), input).toBe(value % 4 === 0);
				}
			}
		}
	});
});
