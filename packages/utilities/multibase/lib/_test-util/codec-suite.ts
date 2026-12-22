import { describe, expect, it } from 'vitest';

export interface Codec {
	encode: (bytes: Uint8Array) => string;
	decode: (str: string) => Uint8Array;
}

interface Vectors {
	valid: [text: string, encoded: string][];
	invalid: [encoded: string, reason: string][];
}

const VECTORS = {
	base16: {
		valid: [
			// RFC 4648 section 10
			['', ''],
			['f', '66'],
			['fo', '666f'],
			['foo', '666f6f'],
			['foob', '666f6f62'],
			['fooba', '666f6f6261'],
			['foobar', '666f6f626172'],
			['\0\0yes mani !', '0000796573206d616e692021'],
		],
		invalid: [
			['DEADBEEF', 'uppercase'],
			['DeadBeef', 'mixed case'],
			['0', 'lone character'],
			['abc', 'odd length'],
			['gg', 'not hexadecimal'],
			['0z', 'second half of the pair is not hexadecimal'],
			['00zz00', 'invalid pair in the middle'],
			['de ad', 'whitespace'],
			['aĀ', 'non-ASCII'],
			// the low byte of these is 0x30, the character `0`
			['İİ', 'non-ASCII with a hexadecimal low byte'],
		],
	},
	base32: {
		valid: [
			// RFC 4648 section 10, lowercase and without padding
			['', ''],
			['f', 'my'],
			['fo', 'mzxq'],
			['foo', 'mzxw6'],
			['foob', 'mzxw6yq'],
			['fooba', 'mzxw6ytb'],
			['foobar', 'mzxw6ytboi'],
			// long enough for the encoder's unrolled 10-byte loop, followed by a full 5-byte group
			['Decentralize everything!!', 'irswgzloorzgc3djpjssazlwmvzhs5dinfxgoijb'],
			['\0\0yes mani !', 'aaahszltebwwc3tjeaqq'],
		],
		invalid: [
			['MZXW6YTB', 'uppercase'],
			['mzxw6yt1', 'digit outside the alphabet, in a full group'],
			['mzxw1', 'digit outside the alphabet, in the remainder'],
			['mzxw6ytĀ', 'non-ASCII in a full group'],
			['mzxĀ', 'non-ASCII in the remainder'],
			['my======', 'padding'],
			['mz', 'non-canonical trailing bits'],
			['m', 'lone character'],
		],
	},
	base58btc: {
		valid: [
			['', ''],
			['hello world', 'StV1DL6CwTryKyV'],
			['yes mani !', '7paNL19xttacUY'],
			['\0yes mani !', '17paNL19xttacUY'],
			['\0\0yes mani !', '117paNL19xttacUY'],
			['\0\0', '11'],
			['Decentralize everything!!', 'UXE7GvtEk8XTXs1GF8HSGbVA9FCX9SEBPe'],
		],
		invalid: [
			['a!', 'punctuation'],
			['StV1DL6CwTryKy0', '0 is not in the alphabet'],
			['StV1DL6CwTryKyl', 'l is not in the alphabet'],
			['Ā', 'non-ASCII, unpaired'],
			['aĀ', 'non-ASCII, paired'],
			['abĀ', 'non-ASCII in the remainder'],
			['a\u{1f600}', 'astral character'],
		],
	},
	base64: {
		valid: [
			// RFC 4648 section 10, without padding
			['', ''],
			['f', 'Zg'],
			['fo', 'Zm8'],
			['foo', 'Zm9v'],
			['foob', 'Zm9vYg'],
			['fooba', 'Zm9vYmE'],
			['foobar', 'Zm9vYmFy'],
			['????', 'Pz8/Pw'],
		],
		invalid: [
			['Pz8/Pw==', 'padding'],
			['PP', 'non-canonical trailing bits, one byte'],
			['Pz9', 'non-canonical trailing bits, two bytes'],
			['P', 'lone character'],
			['AŁAA', 'non-ASCII aliasing'],
			['AB-C', 'url alphabet'],
			['AB_C', 'url alphabet'],
			['Pz8 /Pw', 'whitespace'],
			['A B', 'whitespace'],
			['!!!!', 'punctuation'],
		],
	},
	base64pad: {
		valid: [
			// RFC 4648 section 10
			['', ''],
			['f', 'Zg=='],
			['fo', 'Zm8='],
			['foo', 'Zm9v'],
			['foob', 'Zm9vYg=='],
			['fooba', 'Zm9vYmE='],
			['foobar', 'Zm9vYmFy'],
			['????', 'Pz8/Pw=='],
		],
		invalid: [
			['Pz8/Pw', 'missing padding'],
			['PA=', 'insufficient padding'],
			['PA===', 'excess padding'],
			['AA=A', 'interior padding'],
			['====', 'only padding'],
			['PP==', 'non-canonical trailing bits'],
			['Pz8_Pw==', 'url alphabet'],
			['Pz8/ Pw==', 'whitespace'],
		],
	},
	base64url: {
		valid: [
			['', ''],
			['f', 'Zg'],
			['fo', 'Zm8'],
			['foo', 'Zm9v'],
			['????', 'Pz8_Pw'],
		],
		invalid: [
			['Pz8/Pw', 'standard alphabet'],
			['Pz8_Pw==', 'padding'],
			['PP', 'non-canonical trailing bits'],
			['Pz8 _Pw', 'whitespace'],
		],
	},
	base64urlpad: {
		valid: [
			['', ''],
			['f', 'Zg=='],
			['fo', 'Zm8='],
			['foo', 'Zm9v'],
			['????', 'Pz8_Pw=='],
		],
		invalid: [
			['Pz8_Pw', 'missing padding'],
			['Pz8/Pw==', 'standard alphabet'],
			['PP==', 'non-canonical trailing bits'],
		],
	},
} satisfies Record<string, Vectors>;

/**
 * registers the tests every implementation of a codec must pass.
 *
 * @param name codec being implemented
 * @param backend label for the implementation
 * @param codec implementation to test
 */
export const testCodec = (name: keyof typeof VECTORS, backend: string, { encode, decode }: Codec): void => {
	const { valid, invalid }: Vectors = VECTORS[name];

	describe(`${name} (${backend})`, () => {
		it.each(valid)('converts %j to and from %j', (text, encoded) => {
			const bytes = new TextEncoder().encode(text);

			expect(encode(bytes)).toBe(encoded);
			// copied, as backends may return a Buffer-backed view
			expect(Uint8Array.from(decode(encoded))).toEqual(bytes);
		});

		it.each(invalid)('rejects %j: %s', (encoded) => {
			expect(() => decode(encoded)).toThrow();
		});

		it('round-trips every byte value at every group alignment', () => {
			for (let length = 0; length <= 48; length++) {
				for (let start = 0; start < 256; start += 37) {
					const bytes = Uint8Array.from({ length }, (_, i) => start + i * 73);

					expect(Uint8Array.from(decode(encode(bytes)))).toEqual(bytes);
				}
			}
		});
	});
};
