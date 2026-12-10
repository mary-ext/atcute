import * as CBOR from '@atcute/cbor';
import { encodeUtf8, toSha256Sync } from '@atcute/uint8array';

import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import type { TreeEntry } from './types.ts';

/**
 * maximum MST traversal depth before a tree is rejected. repositories are reproducible from their contents,
 * so legitimate trees are shallow (well under this); the cap exists to bound recursion and prevent stack
 * overflow from a hostile archive chaining nodes arbitrarily deep.
 */
export const MAX_MST_DEPTH = 256;

/**
 * maximum number of entries in a single MST node. bounds per-node work against key-mining attacks that pack
 * many entries into one node to amplify storage and processing cost.
 */
export const MAX_NODE_ENTRIES = 8192;

const MST_KEY_RE = /^[a-zA-Z0-9_~.:-]+\/[a-zA-Z0-9_~.:-]+$/;

/**
 * checks if a string is a valid MST key (`collection/rkey`)
 *
 * @param str the string to validate
 * @returns true if the string matches MST key rules, false otherwise
 */
export const isMstKey = (str: string): boolean => {
	return str.length >= 3 && str.length <= 1024 && MST_KEY_RE.test(str);
};

/**
 * asserts that a string is a valid MST key
 *
 * @param str the string to validate
 * @throws {InvalidMstKeyError} if the string is not a valid MST key
 */
export const assertMstKey = (str: string): void => {
	if (!isMstKey(str)) {
		throw new InvalidMstKeyError(str);
	}
};

/**
 * splits a validated MST key into its collection and record key. the key must already be validated (see
 * {@link isMstKey} / {@link decodeMstKey}).
 *
 * @param key the full MST key (`collection/rkey`)
 * @returns the collection and record key
 */
export const parseMstKey = (key: string): { collection: string; rkey: string } => {
	const slash = key.indexOf('/');
	return { collection: key.slice(0, slash), rkey: key.slice(slash + 1) };
};

/**
 * encodes a key string as bytes (fast ASCII copy with UTF-8 fallback)
 *
 * @param key the key string to encode
 * @returns the encoded bytes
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
 * computes the MST layer height for a given key by counting leading 2-bit zero chunks in its SHA-256 hash
 *
 * @param key the key to compute height for
 * @returns the height (number of leading 2-bit zero chunks)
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
 * reconstructs and validates an MST key from its prefix-compressed tree entry. enforces integer prefix
 * bounds, byte-accurate 1:1 ASCII suffix decoding, maximal prefix compaction, valid MST key syntax, and
 * strict ascending order within the node.
 *
 * @param prevKey the previous entry's key in the same node (empty string for the first entry)
 * @param entry the tree entry to decode
 * @returns the full key for this entry
 * @throws {InvalidMstNodeError} if the entry's prefix length, prefix compaction, or sort order is invalid
 * @throws {InvalidMstKeyError} if the reconstructed key is not a valid MST key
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
