import { toBytes } from '../bytes.ts';

/** values with their only valid encoding, in base16. most come from RFC 8949 appendix A */
export const VECTORS: [value: unknown, encoded: string][] = [
	[false, 'f4'],
	[true, 'f5'],
	[null, 'f6'],

	[0, '00'],
	[1, '01'],
	[23, '17'],
	[24, '1818'],
	[255, '18ff'],
	[256, '190100'],
	[1000, '1903e8'],
	[65_535, '19ffff'],
	[65_536, '1a00010000'],
	[1_000_000, '1a000f4240'],
	[4_294_967_295, '1affffffff'],
	[4_294_967_296, '1b0000000100000000'],
	[1_000_000_000_000, '1b000000e8d4a51000'],
	[Number.MAX_SAFE_INTEGER, '1b001fffffffffffff'],
	[-1, '20'],
	[-24, '37'],
	[-25, '3818'],
	[-1000, '3903e7'],
	[Number.MIN_SAFE_INTEGER, '3b001ffffffffffffe'],

	[1.1, 'fb3ff199999999999a'],
	[-4.1, 'fbc010666666666666'],
	[5e-324, 'fb0000000000000001'],

	['', '60'],
	['a', '6161'],
	['"\\', '62225c'],
	['ü', '62c3bc'],
	['水', '63e6b0b4'],
	['𐅑', '64f0908591'],
	['hello world!', '6c68656c6c6f20776f726c6421'],
	// U+0100 and both surrogates of U+1F600 have a low byte which looks like ASCII
	['abĀĀĀĀĀz', '6d6162c480c480c480c480c4807a'],
	['hellooo😀', '6b68656c6c6f6f6ff09f9880'],
	// a UTF-16 length of 23 fits a one-byte header, but its UTF-8 length doesn't
	['é'.repeat(23), `782e${'c3a9'.repeat(23)}`],
	// the encoder guesses the header size from the UTF-16 length, too large and then too small here
	['aaaaaaaaaaaé', '6d6161616161616161616161c3a9'],
	['水'.repeat(100), `79012c${'e6b0b4'.repeat(100)}`],
	['a'.repeat(28), `781c${'61'.repeat(28)}`],
	[`${'a'.repeat(28)}😀`, `7820${'61'.repeat(28)}f09f9880`],
	['a'.repeat(1024), `790400${'61'.repeat(1024)}`],
	['🙂'.repeat(512), `790800${'f09f9982'.repeat(512)}`],

	[[], '80'],
	[[1, 2, 3], '83010203'],
	[[1, [2, 3], [4, 5]], '8301820203820405'],
	[{}, 'a0'],
	[{ a: 1, b: [2, 3] }, 'a26161016162820203'],
	[['a', { b: 'c' }], '826161a161626163'],
	// shorter keys come first, then bytewise order
	[{ aa: 1, b: 2, a: 3 }, 'a361610361620262616101'],
	// é is a single UTF-16 code unit, but takes up two bytes
	[{ é: 1, aa: 2 }, 'a26261610262c3a901'],
	[{ '\ufffd': 1 }, 'a163efbfbd01'],
	[{ constructor: 1 }, 'a16b636f6e7374727563746f7201'],

	[toBytes(new Uint8Array(0)), '40'],
	[toBytes(Uint8Array.of(1, 2, 3, 4)), '4401020304'],
];

/** a cid-link with its only valid encoding, in base16 */
export const CID_LINK_VECTOR: [cid: string, encoded: string] = [
	'bafyreihffx5a2e7k5uwrmmgofbvzujc5cmw5h4espouwuxt3liqoflx3ee',
	'd82a58250001711220e52dfa0d13eaed2d1630ce286b9a245d132dd3f0927ba96a5e7b5a20e2aefb21',
];
