import * as CBOR from '@atcute/cbor';
import { encodeUtf8, toSha256Sync } from '@atcute/uint8array';

import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import type { TreeEntry } from './types.ts';

// legitimate MSTs are shallow; the cap bounds recursion against hostile archives
/** maximum MST traversal depth */
export const MAX_MST_DEPTH = 256;

// bounds per-node work against key-mining attacks
/** maximum number of entries in a single MST node */
export const MAX_NODE_ENTRIES = 8192;

const MST_KEY_RE = /^[a-zA-Z0-9_~.:-]+\/[a-zA-Z0-9_~.:-]+$/;

/**
 * checks if a string is a valid MST key (`collection/rkey`)
 *
 * @param str string to validate
 * @returns true if valid
 */
export const isMstKey = (str: string): boolean => {
	return str.length >= 3 && str.length <= 1024 && MST_KEY_RE.test(str);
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

/**
 * computes the MST layer height for a key
 *
 * @param key MST key
 * @returns layer height
 */
export const getKeyHeight = (key: string): number => {
	const hash = toSha256Sync(encodeKey(key));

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

	// the spec counts the shared prefix and sorts keys by raw bytes, and valid repo paths are ASCII. decode the
	// suffix bytes 1:1 into code units so `p` (a byte count) is a valid string index and string comparison
	// matches byte order; any non-ASCII byte yields a code unit `isMstKey` rejects
	const bytes = CBOR.fromBytes(entry.k);
	let suffix = '';
	for (let i = 0, il = bytes.length; i < il; i++) {
		suffix += String.fromCharCode(bytes[i]!);
	}

	if (prevKey[prefixLen] === suffix[0]) {
		throw new InvalidMstNodeError(`invalid mst node; suboptimal key prefix length`);
	}

	const key = prevKey.slice(0, prefixLen) + suffix;
	if (!isMstKey(key)) {
		throw new InvalidMstKeyError(key);
	}

	if (key <= prevKey) {
		throw new InvalidMstNodeError(`invalid mst node; keys are out of order`);
	}

	return key;
};
