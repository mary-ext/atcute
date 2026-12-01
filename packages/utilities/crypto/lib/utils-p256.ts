import { assertType, isCompressedPoint } from './utils.ts';

// NIST SP 800-186, § 3.2.1.3. P-256 -- https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-186.pdf
export const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
export const P256_A = 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn;
export const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
export const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const readBe256 = (bytes: Uint8Array, offset: number): bigint => {
	const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 32);
	return (
		(view.getBigUint64(0) << 192n) |
		(view.getBigUint64(8) << 128n) |
		(view.getBigUint64(16) << 64n) |
		view.getBigUint64(24)
	);
};

const writeBe256 = (bytes: Uint8Array, offset: number, value: bigint): void => {
	const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 32);
	view.setBigUint64(0, value >> 192n);
	view.setBigUint64(8, value >> 128n);
	view.setBigUint64(16, value >> 64n);
	view.setBigUint64(24, value);
};

const sqModP = (v: bigint, n: number): bigint => {
	for (let i = 0; i < n; i++) {
		v = (v * v) % P256_P;
	}

	return v;
};

// computes a^((p + 1) / 4) mod p using an addition chain for P-256:
// (p + 1) / 4 = (((2^32 - 1) * 2^32 + 1) * 2^96 + 1) * 2^94
const sqrtModP256 = (a: bigint): bigint => {
	const t1 = (sqModP(a, 1) * a) % P256_P;
	const t2 = (sqModP(t1, 2) * t1) % P256_P;
	const t3 = (sqModP(t2, 4) * t2) % P256_P;
	const t4 = (sqModP(t3, 8) * t3) % P256_P;
	const t5 = (sqModP(t4, 16) * t4) % P256_P;
	const t6 = (sqModP(t5, 32) * a) % P256_P;
	const t7 = (sqModP(t6, 96) * a) % P256_P;
	return sqModP(t7, 94);
};

/**
 * decompresses a 33-byte SEC 1 compressed P-256 point into its 65-byte uncompressed form (`0x04 || X || Y`).
 *
 * @param coords 33-byte compressed P-256 point
 * @returns newly allocated 65-byte uncompressed point
 * @throws {TypeError} if `coords` is not a valid compressed P-256 point
 */
export const uncompressP256Point = (coords: Uint8Array): Uint8Array<ArrayBuffer> => {
	assertType(isCompressedPoint(coords), `not a compressed point`);
	assertType(coords.length === 33, `invalid compressed point length`);

	const x = readBe256(coords, 1);
	assertType(x < P256_P, `invalid curve point`);

	const y2 = (((x * x + P256_A) % P256_P) * x + P256_B) % P256_P;

	let y = sqrtModP256(y2);
	assertType((y * y) % P256_P === y2, `invalid curve point`);

	if (((coords[0]! ^ Number(y & 1n)) & 1) !== 0) {
		y = P256_P - y;
	}

	const res = new Uint8Array(65);
	res[0] = 0x04;
	res.set(coords.subarray(1), 1);
	writeBe256(res, 33, y);

	return res;
};
