import { toBase58Btc } from '@atcute/multibase';
import { concat } from '@atcute/uint8array';

import type { PrivateKey } from './types.ts';

// -- Cryptographic commons --

export interface CurveOrder {
	order: Uint8Array;
	halfOrder: Uint8Array;
}

// NIST SP 800-186, § 3.2.1.3. P-256
// n      = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551
// n >> 1 = 0x7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8
export const P256_CURVE_ORDER: CurveOrder = {
	order: /*#__PURE__*/ Uint8Array.from([
		0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xbc,
		0xe6, 0xfa, 0xad, 0xa7, 0x17, 0x9e, 0x84, 0xf3, 0xb9, 0xca, 0xc2, 0xfc, 0x63, 0x25, 0x51,
	]),
	halfOrder: /*#__PURE__*/ Uint8Array.from([
		0x7f, 0xff, 0xff, 0xff, 0x80, 0x00, 0x00, 0x00, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xde,
		0x73, 0x7d, 0x56, 0xd3, 0x8b, 0xcf, 0x42, 0x79, 0xdc, 0xe5, 0x61, 0x7e, 0x31, 0x92, 0xa8,
	]),
};

// SEC 2, ver. 2.0, § 2.4.1 Recommended Parameters secp256k1
// n      = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141
// n >> 1 = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0
export const SECP256K1_CURVE_ORDER: CurveOrder = {
	order: /*#__PURE__*/ Uint8Array.from([
		0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe, 0xba,
		0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
	]),
	halfOrder: /*#__PURE__*/ Uint8Array.from([
		0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x5d,
		0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d, 0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
	]),
};

export const isValidPrivateScalar = (scalar: Uint8Array, curve: CurveOrder): boolean => {
	const order = curve.order;
	const len = order.length;
	if (scalar.length !== len) {
		return false;
	}

	let allZero = true;
	let lessThanOrder = false;

	for (let i = 0; i < len; i++) {
		const a = scalar[i]!;
		const b = order[i]!;

		if (a !== 0) {
			allZero = false;
		}
		if (!lessThanOrder && a !== b) {
			if (a > b) {
				return false;
			}
			lessThanOrder = true;
		}
	}

	return !allZero && lessThanOrder;
};

export const isSignatureNormalized = (sig: Uint8Array, curve: CurveOrder): boolean => {
	// reference: [1] RFC 7518 JWA, § 3.4 (IEEE P1363 big-endian r || s)
	//            [2] Bitcoin BIP 0146 -- https://github.com/bitcoin/bips/blob/665712c/bip-0146.mediawiki#low_s
	// upper bound is inclusive (`s <= n >> 1`)
	const halfOrder = curve.halfOrder;
	const len = halfOrder.length;
	if (sig.length !== len * 2) {
		return false;
	}

	for (let i = 0; i < len; i++) {
		const a = sig[len + i]!;
		const b = halfOrder[i]!;
		if (a !== b) {
			return a < b;
		}
	}

	return true;
};

/**
 * normalizes an IEEE P1363 `(r || s)` ECDSA signature to low-S form in place.
 *
 * @param sig raw signature bytes (mutated in place when high-S)
 * @param curve curve order and half-order bytes
 * @returns `sig`, normalized to low-S
 */
export const normalizeSignature = (
	sig: Uint8Array<ArrayBuffer>,
	curve: CurveOrder,
): Uint8Array<ArrayBuffer> => {
	// reference: [1] Bitcoin BIP 0146 -- https://github.com/bitcoin/bips/blob/665712c/bip-0146.mediawiki#low_s
	//            [2] SEC 1, ver. 2.0, § 4.1.3 Signing Operation -- https://www.secg.org/sec1-v2.pdf
	const order = curve.order;
	const len = order.length;

	if (sig.length === len * 2 && !isSignatureNormalized(sig, curve)) {
		// given `n / 2 < s < n`, `-s mod n` is `n - s`
		let borrow = 0;
		for (let i = len - 1; i >= 0; i--) {
			const diff = order[i]! - sig[len + i]! - borrow;
			sig[len + i] = diff & 0xff;
			borrow = diff >>> 31;
		}
	}

	return sig;
};

/**
 * checks whether an octet string begins with a SEC 1 compressed point prefix (`0x02` or `0x03`).
 *
 * @param coords encoded elliptic curve point bytes
 * @returns `true` if `coords` has a compressed point prefix
 */
export const isCompressedPoint = (coords: Uint8Array): boolean => {
	return coords[0] === 0x02 || coords[0] === 0x03;
};

/**
 * checks whether an octet string begins with a SEC 1 uncompressed point prefix (`0x04`).
 *
 * @param coords encoded elliptic curve point bytes
 * @returns `true` if `coords` has an uncompressed point prefix
 */
export const isUncompressedPoint = (coords: Uint8Array): boolean => {
	return coords[0] === 0x04;
};

/**
 * compresses a SEC 1 uncompressed elliptic curve point (`0x04 || X || Y`) into its compressed form
 * (`0x02/0x03 || X`).
 *
 * @param coords uncompressed point bytes
 * @returns newly allocated compressed point bytes
 * @throws {TypeError} if `coords` is not an uncompressed point
 */
export const compressPoint = (coords: Uint8Array): Uint8Array<ArrayBuffer> => {
	// Reference: [1] SEC 1, ver. 2.0, § 2.3.3 Elliptic-Curve-Point-to-Octet-String Conversion -- https://www.secg.org/sec1-v2.pdf
	// This function creates a copy of the point. If it is already compressed, a TypeError will be thrown.

	// 1. Check if the point is already compressed.
	//    Value 0x04 comes from [1] Action 3.3.
	assertType(isUncompressedPoint(coords), `not an uncompressed point`);
	assertType(coords.length >= 3 && (coords.length & 1) === 1, `invalid uncompressed point length`);

	// 2. Recover the value of N.
	//    Given that coords is "0x04 || X || Y" ([1] Action 3.3.), N is equal to `(len(coords) - 1) / 2`.
	//    For the sake of code minification, also store `len(coords) - 1` to get the LSB of Y.
	const maxIdx = coords.length - 1;
	const n = maxIdx >> 1;

	// 3. Create a copy of the point.
	//    Compressed point is N + 1 bytes (c.f. [1] Action 2.1.).
	//    It so happens the 1st byte here is garbage, and the following n bytes are X already.
	//    Note: slice does make a full copy. https://tc39.es/ecma262/#sec-%typedarray%.prototype.slice
	const compressed = coords.slice(0, n + 1);

	// 4. Compress the Y coordinate, according to [1] Action 2.
	compressed[0] = 2 + (coords[maxIdx]! & 1); // [1] Action 2.3.

	// Done. Return the compressed point.
	return compressed;
};

export const deriveEcPublicKeyFromPrivateKey = async (
	privateKey: CryptoKey,
	usages: KeyUsage[],
): Promise<CryptoKey> => {
	// Getting the public key from just the private key is tricky, and has unfortunate side effects.
	// The only way to get the WebCrypto API to expose raw public components is to export the key as a Json Web Key (JWK).
	// From there we can discard the private part and import back "just" the public part.
	//
	// Unfortunately, this means allocating a DOMString that holds the private key material on it.
	// As strings are immutable, we cannot alter the string in any way, including to wipe it off (zeroize it).
	// Even if the string will live for a few microseconds, it will stay in memory for an unknown amount of time before being overwritten.
	//
	// There is unfortunately no other way, without implementing low level cryptographic primitives, which would
	// be unsafe as there is no way to truly ensure constant-time execution (even via WASM).

	// 1. Export the private key in JWK format.
	const jwk = await crypto.subtle.exportKey('jwk', privateKey);

	// 2. Drop private key material.
	//    Reference: RFC 7518 JSON Web Algorithms, § 6.2.2. Parameters for Elliptic Curve Private Keys -- https://datatracker.ietf.org/doc/html/rfc7518#section-6.2.2
	delete jwk.d;

	// 3. Update allowed key operations
	//    Reference: RFC 7517 JSON Web Key, § 4.3. "key_ops" (Key Operations) Parameter
	jwk.key_ops = usages;

	// 4. Import back the key.
	//    We only ever use extractable public keys here. There is also little point in non-extractable public keys.
	const publicKey = await crypto.subtle.importKey('jwk', jwk, privateKey.algorithm, true, usages);

	// Done. Return the public key.
	return publicKey;
};

const readDerHeader = (buf: Uint8Array, pos: number): [start: number, length: number] => {
	let start = pos + 2;
	let length = buf[pos + 1]!;

	// Long form: the low 7 bits count the length octets that follow.
	if (length > 0x7f) {
		const end = start + length - 0x80;

		length = 0;
		while (start < end) {
			length = (length << 8) | buf[start++]!;
		}
	}

	return [start, length];
};

/**
 * Extracts the private scalar out of a PKCS#8-wrapped EC private key.
 *
 * ```text
 * PrivateKeyInfo ::= SEQUENCE { version INTEGER, algorithm AlgorithmIdentifier, privateKey OCTET STRING }
 * ECPrivateKey   ::= SEQUENCE { version INTEGER, privateKey OCTET STRING, [0] parameters?, [1] publicKey? }
 * ```
 *
 * Must not be pointed at untrusted bytes.
 *
 * @param pkcs8 DER-encoded PKCS#8 private key
 * @param size Expected scalar length, in bytes
 * @returns A view aliasing `pkcs8`, so that wiping it also wipes the scalar
 * @throws {SyntaxError} If the scalar isn't `size` bytes long
 */
export const extractEcPrivateScalar = (
	pkcs8: Uint8Array<ArrayBuffer>,
	size: number,
): Uint8Array<ArrayBuffer> => {
	// The scalar sits at no fixed offset: ECPrivateKey's trailing optional fields are emitted or not
	// depending on the runtime, widening the enclosing length prefixes when present.
	// Both version values fit in one content octet, so DER pins either version TLV to three bytes.
	let pos = readDerHeader(pkcs8, 0)[0] + 3; // enter PrivateKeyInfo, skip version

	const [algorithmStart, algorithmLength] = readDerHeader(pkcs8, pos);
	pos = readDerHeader(pkcs8, algorithmStart + algorithmLength)[0]; // skip algorithm, enter privateKey
	pos = readDerHeader(pkcs8, pos)[0] + 3; // enter ECPrivateKey, skip version

	const [start, length] = readDerHeader(pkcs8, pos); // privateKey
	// The declared length rejects a scalar padded out by trailing fields; the bound, one running past the buffer.
	assertSyntax(length === size && start + size <= pkcs8.length, `expected a ${size} byte scalar`);

	return pkcs8.subarray(start, start + size);
};

const CHALLENGE = new Uint8Array([0x62, 0x6e, 0x75, 0x79, 0x20, 0x72, 0x20, 0x71, 0x74, 0x20, 0x3a, 0x33]);
export const checkKeypairRelationship = async (keypair: PrivateKey): Promise<void> => {
	try {
		// Sign and verify an arbitrary message to verify the keys are indeed related to each other.
		const sig = await keypair.sign(CHALLENGE);
		const res = await keypair.verify(sig, CHALLENGE);

		if (res) {
			return;
		}
	} catch {
		// Do nothing
	}

	assertType(false, `private and public keys are not related to each other`);
};

export const toMultikey = (prefix: Uint8Array, keyBytes: Uint8Array): string => {
	const encoded = toBase58Btc(concat([prefix, keyBytes]));
	return `z${encoded}`;
};

// -- Checks --
// Shorter than writing "if (!...) throw new (...)" every time

// Gotcha: https://github.com/microsoft/TypeScript/issues/53450
type CheckFn = (condition: boolean, message: string) => asserts condition;

export const assertType: CheckFn = (condition, message) => {
	if (!condition) {
		throw new TypeError(message);
	}
};

export const assertSyntax: CheckFn = (condition, message) => {
	if (!condition) {
		throw new SyntaxError(message);
	}
};

export const assertUnreachable = (_: never, message: string): never => {
	throw new Error(message);
};
