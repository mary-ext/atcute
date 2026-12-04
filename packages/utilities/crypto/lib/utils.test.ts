import { describe, expect, it } from 'vitest';

import { P256_N, uncompressP256Point } from './utils-p256.ts';
import {
	P256_CURVE_ORDER,
	SECP256K1_CURVE_ORDER,
	compressPoint,
	extractEcPrivateScalar,
	isCompressedPoint,
	isSignatureNormalized,
	isUncompressedPoint,
	isValidPrivateScalar,
	normalizeSignature,
} from './utils.ts';

const OID_PRIME256V1 = [0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
const OID_SECP256K1 = [0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a];
const OID_EC_PUBLIC_KEY = [0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];

const encodeLength = (n: number): number[] => {
	if (n < 0x80) {
		return [n];
	}

	const octets: number[] = [];
	for (let v = n; v > 0; v >>>= 8) {
		octets.unshift(v & 0xff);
	}

	return [0x80 + octets.length, ...octets];
};

const tlv = (tag: number, ...content: number[][]): number[] => {
	const body = content.flat();
	return [tag, ...encodeLength(body.length), ...body];
};

interface Shape {
	parameters: boolean;
	publicKey: boolean;
}

const buildPkcs8 = (curveOid: number[], scalar: Uint8Array, shape: Shape): Uint8Array<ArrayBuffer> => {
	const point = new Uint8Array(65).fill(0xcc);
	point[0] = 0x04;

	const ecPrivateKey = tlv(
		0x30,
		[0x02, 0x01, 0x01],
		tlv(0x04, [...scalar]),
		...(shape.parameters ? [tlv(0xa0, curveOid)] : []),
		...(shape.publicKey ? [tlv(0xa1, tlv(0x03, [0x00], [...point]))] : []),
	);

	return Uint8Array.from(
		tlv(0x30, [0x02, 0x01, 0x00], tlv(0x30, OID_EC_PUBLIC_KEY, curveOid), tlv(0x04, ecPrivateKey)),
	);
};

const SCALAR = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

const indexOfSequence = (haystack: Uint8Array, needle: Uint8Array): number => {
	for (let i = 0; i <= haystack.length - needle.length; i++) {
		if (needle.every((byte, j) => haystack[i + j] === byte)) {
			return i;
		}
	}

	return -1;
};

describe('extractEcPrivateScalar()', () => {
	// the optional fields trail the scalar, but their presence widens the enclosing length prefixes
	const SHAPES: [name: string, shape: Shape][] = [
		['neither optional field', { parameters: false, publicKey: false }],
		['parameters only', { parameters: true, publicKey: false }],
		['public key only', { parameters: false, publicKey: true }],
		['both optional fields', { parameters: true, publicKey: true }],
	];

	for (const [curve, oid] of [
		['p256', OID_PRIME256V1],
		['secp256k1', OID_SECP256K1],
	] as const) {
		for (const [name, shape] of SHAPES) {
			it(`extracts the ${curve} scalar with ${name}`, () => {
				expect(extractEcPrivateScalar(buildPkcs8(oid, SCALAR, shape), 32)).toEqual(SCALAR);
			});
		}
	}

	it('returns a view, so wiping the scalar also wipes the input', () => {
		const pkcs8 = buildPkcs8(OID_PRIME256V1, SCALAR, { parameters: false, publicKey: true });

		const scalar = extractEcPrivateScalar(pkcs8, 32);
		expect(scalar.buffer).toBe(pkcs8.buffer);
		expect(indexOfSequence(pkcs8, SCALAR)).not.toBe(-1);

		scalar.fill(0);

		expect(indexOfSequence(pkcs8, SCALAR)).toBe(-1);
	});

	it('throws on an unexpected scalar length', () => {
		// trailing fields keep 32 bytes readable, so only the declared length catches this
		const pkcs8 = buildPkcs8(OID_PRIME256V1, SCALAR.subarray(0, 31), { parameters: true, publicKey: true });

		expect(() => extractEcPrivateScalar(pkcs8, 32)).toThrow(SyntaxError);
	});

	it('throws on a truncated key', () => {
		const pkcs8 = buildPkcs8(OID_PRIME256V1, SCALAR, { parameters: false, publicKey: false });

		expect(() => extractEcPrivateScalar(pkcs8.subarray(0, 50), 32)).toThrow(SyntaxError);
	});
});

describe('P-256 point compression', () => {
	// NIST P-256 generator point G (FIPS 186-4 / SEC 2)
	const G_UNCOMPRESSED = Uint8Array.from([
		0x04, 0x6b, 0x17, 0xd1, 0xf2, 0xe1, 0x2c, 0x42, 0x47, 0xf8, 0xbc, 0xe6, 0xe5, 0x63, 0xa4, 0x40, 0xf2,
		0x77, 0x03, 0x7d, 0x81, 0x2d, 0xeb, 0x33, 0xa0, 0xf4, 0xa1, 0x39, 0x45, 0xd8, 0x98, 0xc2, 0x96, 0x4f,
		0xe3, 0x42, 0xe2, 0xfe, 0x1a, 0x7f, 0x9b, 0x8e, 0xe7, 0xeb, 0x4a, 0x7c, 0x0f, 0x9e, 0x16, 0x2b, 0xce,
		0x33, 0x57, 0x6b, 0x31, 0x5e, 0xce, 0xcb, 0xb6, 0x40, 0x68, 0x37, 0xbf, 0x51, 0xf5,
	]);
	const G_COMPRESSED = Uint8Array.from([
		0x03, 0x6b, 0x17, 0xd1, 0xf2, 0xe1, 0x2c, 0x42, 0x47, 0xf8, 0xbc, 0xe6, 0xe5, 0x63, 0xa4, 0x40, 0xf2,
		0x77, 0x03, 0x7d, 0x81, 0x2d, 0xeb, 0x33, 0xa0, 0xf4, 0xa1, 0x39, 0x45, 0xd8, 0x98, 0xc2, 0x96,
	]);

	it('identifies compressed and uncompressed points', () => {
		expect(isCompressedPoint(G_COMPRESSED)).toBe(true);
		expect(isUncompressedPoint(G_COMPRESSED)).toBe(false);
		expect(isUncompressedPoint(G_UNCOMPRESSED)).toBe(true);
		expect(isCompressedPoint(G_UNCOMPRESSED)).toBe(false);
	});

	it('compresses and decompresses the P-256 generator point', () => {
		expect(compressPoint(G_UNCOMPRESSED)).toEqual(G_COMPRESSED);
		expect(uncompressP256Point(G_COMPRESSED)).toEqual(G_UNCOMPRESSED);

		// verify non-zero byteOffset subarrays
		const padded = new Uint8Array(G_COMPRESSED.length + 5);
		padded.set(G_COMPRESSED, 5);
		expect(uncompressP256Point(padded.subarray(5))).toEqual(G_UNCOMPRESSED);
	});

	it('round-trips generated WebCrypto P-256 public keys', async () => {
		for (let i = 0; i < 8; i++) {
			const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
				'deriveBits',
			]);
			const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));

			const compressed = compressPoint(raw);
			expect(compressed.length).toBe(33);
			expect(uncompressP256Point(compressed)).toEqual(raw);
		}
	});

	it('rejects invalid compressed points', () => {
		expect(() => uncompressP256Point(G_UNCOMPRESSED)).toThrow(TypeError);
		expect(() => uncompressP256Point(G_COMPRESSED.subarray(0, 32))).toThrow(TypeError);

		// x >= p (all 0xff bytes)
		const xOutOfRange = new Uint8Array(33).fill(0xff);
		xOutOfRange[0] = 0x02;
		expect(() => uncompressP256Point(xOutOfRange)).toThrow(TypeError);

		// x = 1 is not on P-256 (1^3 - 3*1 + b has no square root mod p)
		const offCurve = new Uint8Array(33);
		offCurve[0] = 0x02;
		offCurve[32] = 0x01;
		expect(() => uncompressP256Point(offCurve)).toThrow(TypeError);
	});

	it('rejects invalid uncompressed points', () => {
		expect(() => compressPoint(G_COMPRESSED)).toThrow(TypeError);
		expect(() => compressPoint(new Uint8Array([0x04]))).toThrow(TypeError);
		expect(() => compressPoint(new Uint8Array([0x04, 0x01, 0x02, 0x03]))).toThrow(TypeError);
	});
});

const bigintToBytes32 = (value: bigint): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(32);
	for (let i = 31; i >= 0; i--) {
		out[i] = Number(value & 0xffn);
		value >>= 8n;
	}
	return out;
};

const makeSig = (s: bigint): Uint8Array<ArrayBuffer> => {
	const sig = new Uint8Array(64);
	for (let i = 0; i < 32; i++) {
		sig[i] = (i * 7 + 13) & 0xff;
	}
	sig.set(bigintToBytes32(s), 32);
	return sig;
};

describe('signature low-S normalization', () => {
	const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

	for (const [name, curve, orderBig] of [
		['P-256', P256_CURVE_ORDER, P256_N],
		['secp256k1', SECP256K1_CURVE_ORDER, SECP256K1_N],
	] as const) {
		const halfBig = orderBig >> 1n;

		it(`matches the ${name} order and half-order constants`, () => {
			expect(curve.order).toEqual(bigintToBytes32(orderBig));
			expect(curve.halfOrder).toEqual(bigintToBytes32(halfBig));
		});

		it(`classifies and normalizes ${name} boundary and byte-by-byte values`, () => {
			const values: bigint[] = [
				0n,
				1n,
				2n,
				halfBig - 2n,
				halfBig - 1n,
				halfBig,
				halfBig + 1n,
				halfBig + 2n,
				orderBig - 2n,
				orderBig - 1n,
			];

			// differ from halfOrder at every byte position to cover early and late loop exits
			for (let idx = 0; idx < 32; idx++) {
				const below = curve.halfOrder.slice();
				if (below[idx]! > 0) {
					below[idx] = below[idx]! - 1;
					const sig = new Uint8Array(64);
					sig.set(below, 32);
					expect(isSignatureNormalized(sig, curve)).toBe(true);
				}

				const above = curve.halfOrder.slice();
				if (above[idx]! < 0xff) {
					above[idx] = above[idx]! + 1;
					const sig = new Uint8Array(64);
					sig.set(above, 32);
					expect(isSignatureNormalized(sig, curve)).toBe(false);
				}
			}

			for (const s of values) {
				const isLow = s <= halfBig;
				const sig = makeSig(s);
				const r = sig.slice(0, 32);

				expect(isSignatureNormalized(sig, curve)).toBe(isLow);

				const expectedS = isLow ? s : orderBig - s;
				const expected = makeSig(expectedS);

				const normalized = normalizeSignature(sig, curve);
				expect(normalized).toBe(sig);
				expect(normalized.subarray(0, 32)).toEqual(r);
				expect(normalized).toEqual(expected);
				expect(isSignatureNormalized(normalized, curve)).toBe(true);

				// idempotent on already-normalized signatures
				expect(normalizeSignature(normalized, curve)).toEqual(expected);
			}
		});

		it(`handles ${name} subarrays with non-zero byteOffset`, () => {
			const s = halfBig + 12345n;
			const padded = new Uint8Array(71);
			padded.set(makeSig(s), 5);
			const sub = padded.subarray(5, 69);

			expect(isSignatureNormalized(sub, curve)).toBe(false);
			normalizeSignature(sub, curve);
			expect(sub).toEqual(makeSig(orderBig - s));
			expect(isSignatureNormalized(sub, curve)).toBe(true);
		});
	}

	it('rejects non-64-byte signatures in isSignatureNormalized and leaves them unchanged in normalizeSignature', () => {
		for (const len of [0, 32, 63, 65]) {
			const sig = new Uint8Array(len).fill(0xff);
			const copy = sig.slice();

			expect(isSignatureNormalized(sig, P256_CURVE_ORDER)).toBe(false);
			expect(normalizeSignature(sig, P256_CURVE_ORDER)).toEqual(copy);
		}
	});
});

describe('isValidPrivateScalar()', () => {
	const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

	for (const [name, curve, orderBig] of [
		['P-256', P256_CURVE_ORDER, P256_N],
		['secp256k1', SECP256K1_CURVE_ORDER, SECP256K1_N],
	] as const) {
		it(`validates ${name} boundary and byte-by-byte values`, () => {
			expect(isValidPrivateScalar(bigintToBytes32(0n), curve)).toBe(false);
			expect(isValidPrivateScalar(bigintToBytes32(1n), curve)).toBe(true);
			expect(isValidPrivateScalar(bigintToBytes32(2n), curve)).toBe(true);
			expect(isValidPrivateScalar(bigintToBytes32(orderBig - 1n), curve)).toBe(true);
			expect(isValidPrivateScalar(bigintToBytes32(orderBig), curve)).toBe(false);
			expect(isValidPrivateScalar(bigintToBytes32(orderBig + 1n), curve)).toBe(false);
			expect(isValidPrivateScalar(new Uint8Array(32).fill(0xff), curve)).toBe(false);

			for (let idx = 0; idx < 32; idx++) {
				const below = curve.order.slice();
				if (below[idx]! > 0) {
					below[idx] = below[idx]! - 1;
					expect(isValidPrivateScalar(below, curve)).toBe(true);
				}

				const above = curve.order.slice();
				if (above[idx]! < 0xff) {
					above[idx] = above[idx]! + 1;
					expect(isValidPrivateScalar(above, curve)).toBe(false);
				}
			}
		});

		it(`handles ${name} subarrays and rejects invalid lengths`, () => {
			const padded = new Uint8Array(40);
			padded.set(bigintToBytes32(orderBig - 1n), 5);
			expect(isValidPrivateScalar(padded.subarray(5, 37), curve)).toBe(true);

			for (const len of [0, 31, 33]) {
				expect(isValidPrivateScalar(new Uint8Array(len).fill(1), curve)).toBe(false);
			}
		});
	}
});
