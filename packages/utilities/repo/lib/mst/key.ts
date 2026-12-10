import * as CBOR from '@atcute/cbor';
import { decodeUtf8From, encodeUtf8, toSha256Sync } from '@atcute/uint8array';

import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import type { TreeEntry } from './types.ts';

// legitimate MSTs are shallow; the cap bounds recursion against hostile archives
/** maximum MST traversal depth */
export const MAX_MST_DEPTH = 256;

// bounds per-node work against key-mining attacks
/** maximum number of entries in a single MST node */
export const MAX_NODE_ENTRIES = 8192;

// lookup table for valid ASCII MST key bytes: 0 = invalid, 1 = segment char, 2 = '/'
/** @internal */
export const KEY_CHAR_LUT = /* @__PURE__ */ (() => {
	const lut = new Uint8Array(256);

	for (let c = 0x30; c <= 0x39; c++) {
		lut[c] = 1; // 0-9
	}
	for (let c = 0x41; c <= 0x5a; c++) {
		lut[c] = 1; // A-Z
	}
	for (let c = 0x61; c <= 0x7a; c++) {
		lut[c] = 1; // a-z
	}

	lut[0x2d] = 1; // -
	lut[0x2e] = 1; // .
	lut[0x3a] = 1; // :
	lut[0x5f] = 1; // _
	lut[0x7e] = 1; // ~
	lut[0x2f] = 2; // /

	return lut;
})();

/**
 * checks if a string is a valid MST key (`collection/rkey`)
 *
 * @param str string to validate
 * @returns true if valid
 */
export const isMstKey = (str: string): boolean => {
	const len = str.length;
	if (len < 3 || len > 1024) {
		return false;
	}

	let slashIdx = -1;
	for (let i = 0; i < len; i++) {
		const code = str.charCodeAt(i);
		if (code > 0x7f) {
			return false;
		}

		const cls = KEY_CHAR_LUT[code]!;
		if (cls === 0) {
			return false;
		}

		if (cls === 2) {
			if (slashIdx !== -1) {
				return false;
			}
			slashIdx = i;
		}
	}

	return slashIdx > 0 && slashIdx < len - 1;
};

/**
 * asserts that a string is a valid MST key
 *
 * @param str string to validate
 * @throws {InvalidMstKeyError} if `str` is not a valid MST key
 */
export const assertMstKey = (str: string): void => {
	if (!isMstKey(str)) {
		throw new InvalidMstKeyError(str);
	}
};

/**
 * splits a validated MST key into its collection and record key
 *
 * @param key validated MST key (`collection/rkey`)
 * @returns collection and record key
 */
export const parseMstKey = (key: string): { collection: string; rkey: string } => {
	const slash = key.indexOf('/');
	return { collection: key.slice(0, slash), rkey: key.slice(slash + 1) };
};

/**
 * encodes a key string to bytes
 *
 * @param key key string
 * @returns encoded bytes
 * @internal
 */
export const encodeKey = (key: string): Uint8Array<ArrayBuffer> => {
	// valid MST keys are ASCII; copy directly to avoid TextEncoder overhead
	const len = key.length;
	const bytes = new Uint8Array(len);

	for (let idx = 0; idx < len; idx++) {
		const code = key.charCodeAt(idx);
		if (code > 0x7f) {
			return encodeUtf8(key);
		}

		bytes[idx] = code;
	}

	return bytes;
};

// FIPS 180-4 round constants and scratch message schedule for single-block ASCII key height
const SHA256_K = /* @__PURE__ */ new Int32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
	0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
	0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
	0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
	0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
	0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
	0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
	0xc67178f2,
]);
const SHA256_W = /* @__PURE__ */ new Int32Array(64);

// pads and completes single-block SHA-256 on `SHA256_W[0..tailWord]` and returns leading zero 2-bit pairs
const computeWHeight = (tailWord: number, tail: number, len: number): number => {
	const w = SHA256_W;
	w[tailWord] = tail;
	for (let j = tailWord + 1; j < 15; j++) {
		w[j] = 0;
	}
	w[15] = len << 3;

	for (let t = 16; t < 64; t++) {
		const x = w[t - 15]!;
		const y = w[t - 2]!;
		const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
		const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
		w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) | 0;
	}

	let a = 0x6a09e667 | 0;
	let b = 0xbb67ae85 | 0;
	let c = 0x3c6ef372 | 0;
	let d = 0xa54ff53a | 0;
	let e = 0x510e527f | 0;
	let f = 0x9b05688c | 0;
	let g = 0x1f83d9ab | 0;
	let h = 0x5be0cd19 | 0;

	for (let t = 0; t < 64; t++) {
		const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
		const t1 = (h + S1 + (g ^ (e & (f ^ g))) + SHA256_K[t]! + w[t]!) | 0;
		const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
		const t2 = (S0 + ((a & b) | (c & (a | b)))) | 0;

		h = g;
		g = f;
		f = e;
		e = (d + t1) | 0;
		d = c;
		c = b;
		b = a;
		a = (t1 + t2) | 0;
	}

	const h0 = (0x6a09e667 + a) | 0;
	if (h0 !== 0) {
		return Math.clz32(h0) >>> 1;
	}
	const h1 = (0xbb67ae85 + b) | 0;
	if (h1 !== 0) {
		return (32 + Math.clz32(h1)) >>> 1;
	}
	const h2 = (0x3c6ef372 + c) | 0;
	if (h2 !== 0) {
		return (64 + Math.clz32(h2)) >>> 1;
	}
	const h3 = (0xa54ff53a + d) | 0;
	if (h3 !== 0) {
		return (96 + Math.clz32(h3)) >>> 1;
	}
	const h4 = (0x510e527f + e) | 0;
	if (h4 !== 0) {
		return (128 + Math.clz32(h4)) >>> 1;
	}
	const h5 = (0x9b05688c + f) | 0;
	if (h5 !== 0) {
		return (160 + Math.clz32(h5)) >>> 1;
	}
	const h6 = (0x1f83d9ab + g) | 0;
	if (h6 !== 0) {
		return (192 + Math.clz32(h6)) >>> 1;
	}
	const h7 = (0x5be0cd19 + h) | 0;
	return (224 + Math.clz32(h7)) >>> 1;
};

const heightFromDigest = (hash: Uint8Array): number => {
	let lz = 0;
	for (let idx = 0; idx < 32; idx++) {
		const byte = hash[idx]!;
		lz += Math.clz32(byte) - 24;

		if (byte !== 0) {
			break;
		}
	}

	return lz >>> 1;
};

// single-block SHA-256 for ASCII keys < 56 bytes (avoids key & digest allocations); returns -1 if non-ASCII
const computeShortAsciiKeyHeight = (key: string): number => {
	const len = key.length;
	const w = SHA256_W;
	let nonAscii = 0;
	let i = 0;

	for (; i + 3 < len; i += 4) {
		const c0 = key.charCodeAt(i);
		const c1 = key.charCodeAt(i + 1);
		const c2 = key.charCodeAt(i + 2);
		const c3 = key.charCodeAt(i + 3);
		nonAscii |= c0 | c1 | c2 | c3;
		w[i >>> 2] = (c0 << 24) | (c1 << 16) | (c2 << 8) | c3;
	}

	let tail: number;
	switch (len & 3) {
		case 0: {
			tail = 0x80000000 | 0;
			break;
		}
		case 1: {
			const c0 = key.charCodeAt(i);
			nonAscii |= c0;
			tail = (c0 << 24) | 0x00800000;
			break;
		}
		case 2: {
			const c0 = key.charCodeAt(i);
			const c1 = key.charCodeAt(i + 1);
			nonAscii |= c0 | c1;
			tail = (c0 << 24) | (c1 << 16) | 0x00008000;
			break;
		}
		default: {
			const c0 = key.charCodeAt(i);
			const c1 = key.charCodeAt(i + 1);
			const c2 = key.charCodeAt(i + 2);
			nonAscii |= c0 | c1 | c2;
			tail = (c0 << 24) | (c1 << 16) | (c2 << 8) | 0x80;
			break;
		}
	}

	if ((nonAscii & ~0x7f) !== 0) {
		return -1;
	}

	return computeWHeight(i >>> 2, tail, len);
};

/**
 * computes the MST layer height directly from UTF-8 key bytes `buf[0..len)`
 *
 * @param buf buffer containing key bytes at offset 0
 * @param len byte length of the key
 * @returns layer height
 * @internal
 */
export const getKeyHeightBytes = (buf: Uint8Array, len: number): number => {
	if (len >= 56) {
		return heightFromDigest(toSha256Sync(buf.subarray(0, len)));
	}

	const w = SHA256_W;
	let i = 0;

	for (; i + 3 < len; i += 4) {
		w[i >>> 2] = (buf[i]! << 24) | (buf[i + 1]! << 16) | (buf[i + 2]! << 8) | buf[i + 3]!;
	}

	let tail: number;
	switch (len & 3) {
		case 0: {
			tail = 0x80000000 | 0;
			break;
		}
		case 1: {
			tail = (buf[i]! << 24) | 0x00800000;
			break;
		}
		case 2: {
			tail = (buf[i]! << 24) | (buf[i + 1]! << 16) | 0x00008000;
			break;
		}
		default: {
			tail = (buf[i]! << 24) | (buf[i + 1]! << 16) | (buf[i + 2]! << 8) | 0x80;
			break;
		}
	}

	return computeWHeight(i >>> 2, tail, len);
};

/**
 * computes the MST layer height for a key
 *
 * @param key MST key
 * @returns layer height
 */
export const getKeyHeight = (key: string): number => {
	if (key.length < 56) {
		const height = computeShortAsciiKeyHeight(key);
		if (height >= 0) {
			return height;
		}
	}

	return heightFromDigest(toSha256Sync(encodeKey(key)));
};

/**
 * reconstructs and validates an MST key from a prefix-compressed tree entry
 *
 * @param prevKey previous entry's key, or empty string for the first entry
 * @param entry tree entry to decode
 * @returns decoded MST key
 * @throws {InvalidMstNodeError} if prefix length, prefix compaction, or sort order is invalid
 * @throws {InvalidMstKeyError} if the decoded key is not a valid MST key
 */
export const decodeMstKey = (prevKey: string, entry: TreeEntry): string => {
	const prefixLen = entry.p;
	if (!(Number.isInteger(prefixLen) && prefixLen >= 0 && prefixLen <= prevKey.length)) {
		throw new InvalidMstNodeError(`invalid mst node; key prefix length out of range; p=${prefixLen}`);
	}

	// valid repo paths are ASCII, so byte offsets match string indices and string order matches byte order.
	// validate suffix bytes against the ASCII LUT before decoding so non-ASCII bytes are rejected consistently
	const bytes = CBOR.fromBytes(entry.k);
	const kLen = bytes.length;

	if (prefixLen < prevKey.length && kLen > 0 && prevKey.charCodeAt(prefixLen) === bytes[0]) {
		throw new InvalidMstNodeError(`invalid mst node; suboptimal key prefix length`);
	}

	const keyLen = prefixLen + kLen;
	let slashIdx = -1;
	let valid = keyLen >= 3 && keyLen <= 1024;

	if (valid && prefixLen > 0) {
		const prevSlash = prevKey.indexOf('/');
		if (prevSlash !== -1 && prevSlash < prefixLen) {
			slashIdx = prevSlash;
		}
	}

	for (let i = 0; i < kLen; i++) {
		const cls = KEY_CHAR_LUT[bytes[i]!]!;
		if (cls === 0) {
			valid = false;
			break;
		}
		if (cls === 2) {
			if (slashIdx !== -1) {
				valid = false;
				break;
			}
			slashIdx = prefixLen + i;
		}
	}

	if (!valid || slashIdx <= 0 || slashIdx >= keyLen - 1) {
		let suffix = '';
		for (let i = 0; i < kLen; i++) {
			suffix += String.fromCharCode(bytes[i]!);
		}
		throw new InvalidMstKeyError(prevKey.slice(0, prefixLen) + suffix);
	}

	const suffix = decodeUtf8From(bytes, 0, kLen);
	const key = prefixLen === 0 ? suffix : prevKey.slice(0, prefixLen) + suffix;

	if (key <= prevKey) {
		throw new InvalidMstNodeError(`invalid mst node; keys are out of order`);
	}

	return key;
};
