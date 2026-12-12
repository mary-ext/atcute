import * as CBOR from '@atcute/cbor';
import { decodeUtf8From, encodeUtf8, toSha256Sync } from '@atcute/uint8array';

import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import type { TreeEntry } from './types.ts';

// legitimate MSTs are shallow; the cap bounds recursion against hostile archives
/** maximum MST traversal depth */
export const MAX_MST_DEPTH = 256;

// bounds per-node work against key-mining attacks
/** maximum entries in a single MST node */
export const MAX_NODE_ENTRIES = 8192;

/**
 * sentinel less than every valid MST key
 *
 * @internal
 */
export const PATH_MIN = '';

/**
 * sentinel greater than every valid MST key
 *
 * @internal
 */
export const PATH_MAX = '\xff';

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
 * finds the smallest index whose key is greater than or equal to `key`
 *
 * @param keys sorted keys
 * @param key key to search for
 * @returns index in `[0, keys.length]`
 * @internal
 */
export const lowerBound = (keys: readonly string[], key: string): number => {
	let lo = 0;
	let hi = keys.length;

	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (keys[mid]! < key) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}

	return lo;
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

/**
 * computes the MST layer height for an encoded key
 *
 * @param key UTF-8 key bytes
 * @returns layer height
 * @internal
 */
export const getKeyHeightBytes = (key: Uint8Array): number => {
	const hash = toSha256Sync(key);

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

/**
 * computes the MST layer height for a key
 *
 * @param key MST key
 * @returns layer height
 */
export const getKeyHeight = (key: string): number => {
	return getKeyHeightBytes(encodeKey(key));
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
