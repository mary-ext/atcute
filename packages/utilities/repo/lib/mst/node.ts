import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { decodeUtf8From } from '@atcute/uint8array';

import { InvalidMstNodeError } from '../errors.ts';

import {
	KEY_CHAR_LUT,
	MAX_NODE_ENTRIES,
	assertMstKey,
	decodeMstKey,
	encodeKey,
	getKeyHeight,
	getKeyHeightBytes,
} from './key.ts';
import type { NodeData, TreeEntry } from './types.ts';

const PREFIX_SCRATCH = /* @__PURE__ */ new Uint16Array(MAX_NODE_ENTRIES);
const KEY_BUF = /* @__PURE__ */ new Uint8Array(1024);
// oxlint-disable-next-line typescript/unbound-method -- called via .call() to bypass Node Buffer.prototype.slice
const u8Slice = Uint8Array.prototype.slice;

/** MST node */
export class MSTNode {
	#height: number | null | undefined;
	/** @internal */
	_cid: CidLink | undefined;
	/** @internal */
	_bytes: Uint8Array | undefined;

	/** sorted keys in this node */
	readonly keys: readonly string[];
	/** value CIDs corresponding to `keys` */
	readonly values: readonly CidLink[];
	/** child subtree CIDs (`keys.length + 1` entries) */
	readonly subtrees: readonly (CidLink | null)[];

	protected constructor(
		keys: readonly string[],
		values: readonly CidLink[],
		subtrees: readonly (CidLink | null)[],
	) {
		this.keys = keys;
		this.values = values;
		this.subtrees = subtrees;
	}

	/**
	 * creates a validated MST node
	 *
	 * @param keys sorted MST keys at the same height
	 * @param values value CIDs corresponding to `keys`
	 * @param subtrees child subtree CIDs (`keys.length + 1` entries)
	 * @returns new MST node
	 * @throws {InvalidMstNodeError} if node structure, sort order, entry count, or key heights are invalid
	 * @throws {InvalidMstKeyError} if any key is invalid
	 */
	static create(
		keys: readonly string[],
		values: readonly CidLink[],
		subtrees: readonly (CidLink | null)[],
	): MSTNode {
		if (subtrees.length !== keys.length + 1) {
			throw new InvalidMstNodeError(`malformed mst node; invalid subtree count`);
		}

		if (keys.length !== values.length) {
			throw new InvalidMstNodeError(`malformed mst node; mismatched keys and values lengths`);
		}

		if (keys.length > MAX_NODE_ENTRIES) {
			throw new InvalidMstNodeError(`mst node has too many entries; count=${keys.length}`);
		}

		let expectedHeight: number | undefined;
		let prevKey = '';

		for (let i = 0, len = keys.length; i < len; i++) {
			const key = keys[i]!;
			assertMstKey(key);

			if (i > 0 && key <= prevKey) {
				throw new InvalidMstNodeError(`malformed mst node; keys are out of order`);
			}

			const height = getKeyHeight(key);
			expectedHeight ??= height;

			if (height !== expectedHeight) {
				throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
			}

			prevKey = key;
		}

		return MSTNode._trusted(keys.slice(), values.slice(), subtrees.slice(), expectedHeight ?? null);
	}

	/**
	 * creates an MST node without validation (caller owns the arrays)
	 *
	 * @param keys sorted array of keys, all at `height`
	 * @param values array of value CIDs corresponding to `keys`
	 * @param subtrees array of subtree CIDs (length must be `keys.length + 1`)
	 * @param height shared key height, null for keyless nodes, or undefined to compute lazily
	 * @returns a new unvalidated MST node
	 * @internal
	 */
	static _trusted(
		keys: readonly string[],
		values: readonly CidLink[],
		subtrees: readonly (CidLink | null)[],
		height: number | null | undefined,
	): MSTNode {
		const node = new MSTNode(keys, values, subtrees);

		// height distinguishes empty trees (0) from keyless intermediate nodes (null)
		if (keys.length > 0 && height !== undefined) {
			node.#height = height;
		}

		return node;
	}

	/**
	 * returns the canonical empty MST node
	 *
	 * @returns empty MST node
	 */
	static empty(): MSTNode {
		if (emptyNode === undefined) {
			emptyNode = MSTNode._trusted([], [], [null], 0);
			emptyNode._cid = EMPTY_NODE_CID;
		}
		return emptyNode;
	}

	/**
	 * deserializes an MST node from DAG-CBOR bytes
	 *
	 * @param bytes DAG-CBOR node bytes
	 * @returns deserialized MST node
	 * @throws {InvalidMstNodeError} if the bytes are not a valid MST node
	 * @throws {InvalidMstKeyError} if any decoded key is invalid
	 */
	static deserialize(bytes: Uint8Array): MSTNode {
		return deserializeMstNode(bytes, true);
	}

	/** whether the node has no keys and no subtrees */
	get isEmpty(): boolean {
		return this.subtrees.length === 1 && this.subtrees[0] === null;
	}

	/** DAG-CBOR bytes of this node */
	get bytes(): Uint8Array {
		let bytes = this._bytes;
		if (bytes === undefined) {
			bytes = serializeNodeFast(this.keys, this.values, this.subtrees) ?? serializeNodeSlow(this);
			this._bytes = bytes;
		}

		return bytes;
	}

	/** CID of this node */
	get cid(): CidLink {
		let cid = this._cid;
		if (cid === undefined) {
			this._cid = cid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, this.bytes));
		}

		return cid;
	}

	/** node height, or null for keyless intermediate nodes */
	get height(): number | null {
		let height = this.#height;
		if (height === undefined) {
			const keys = this.keys;

			if (this.isEmpty) {
				height = 0;
			} else if (keys.length > 0) {
				height = getKeyHeight(keys[0]!);
			} else {
				height = null;
			}

			this.#height = height;
		}

		return height;
	}

	/**
	 * returns the node's height, throwing for keyless intermediate nodes
	 *
	 * @returns node height
	 * @throws {InvalidMstNodeError} if the node is a keyless intermediate node
	 */
	requireHeight(): number {
		const height = this.height;
		if (height === null) {
			throw new InvalidMstNodeError(`indeterminate mst node height`);
		}

		return height;
	}

	/**
	 * finds the smallest index whose key is greater than or equal to `key`
	 *
	 * @param key key to search for
	 * @returns index in `[0, keys.length]`
	 */
	lowerBound(key: string): number {
		const keys = this.keys;
		const len = keys.length;

		// fanout=4 nodes average ~3.7 keys (~90% have <= 8), where linear scan avoids branch misprediction
		if (len <= 8) {
			for (let i = 0; i < len; i++) {
				if (keys[i]! >= key) {
					return i;
				}
			}
			return len;
		}

		let lo = 0;
		let hi = len;

		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (keys[mid]! < key) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}

		return lo;
	}
}

let emptyNode: MSTNode | undefined;

const EMPTY_NODE_CID_BYTES = /* @__PURE__ */ new Uint8Array([
	0x01, 0x71, 0x12, 0x20, 0x9d, 0xfe, 0xfe, 0x61, 0xdd, 0x76, 0xea, 0x3d, 0xca, 0xe5, 0x02, 0x38, 0x80, 0xb0,
	0x83, 0x79, 0xd5, 0x7a, 0xdf, 0x20, 0x48, 0x2d, 0x6f, 0xdb, 0xe2, 0x75, 0x92, 0x89, 0xf6, 0x47, 0x67, 0x7b,
]);

/** CID of the canonical empty MST node (`bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm`) */
export const EMPTY_NODE_CID: CidLink = /* @__PURE__ */ new CID.CidLinkWrapper(EMPTY_NODE_CID_BYTES);

/**
 * deserializes an MST node with optional key-height validation
 *
 * @param bytes DAG-CBOR node bytes
 * @param validateHeights whether to hash and validate all key heights
 * @param cidRef optional CID link or decoded CID, lazily stringified only on error
 * @returns deserialized MST node
 * @internal
 */
export const deserializeMstNode = (
	bytes: Uint8Array,
	validateHeights: boolean,
	cidRef?: CidLink | CID.Cid,
): MSTNode => {
	return deserializeNodeFast(bytes, validateHeights) ?? deserializeNodeSlow(bytes, validateHeights, cidRef);
};

const formatCidRef = (cidRef: CidLink | CID.Cid | undefined): string | undefined => {
	if (cidRef === undefined) {
		return undefined;
	}
	return '$link' in cidRef ? cidRef.$link : CID.toString(cidRef);
};

const commonPrefixLength = (a: string, b: string): number => {
	let idx = 0;
	for (const len = Math.min(a.length, b.length); idx < len; idx++) {
		if (a.charCodeAt(idx) !== b.charCodeAt(idx)) {
			break;
		}
	}

	return idx;
};

// #region fast DAG-CBOR codec

const isDagCborCidTag = (buf: Uint8Array, p: number): boolean => {
	return (
		buf[p] === 0xd8 &&
		buf[p + 1] === 0x2a &&
		buf[p + 2] === 0x58 &&
		buf[p + 3] === 0x25 &&
		buf[p + 4] === 0x00 &&
		buf[p + 5] === CID.CID_VERSION &&
		buf[p + 6] === CID.CODEC_DCBOR &&
		buf[p + 7] === CID.HASH_SHA256 &&
		buf[p + 8] === 32
	);
};

// reads a canonical CBOR header (major type + uint16 argument); returns -1 on mismatch or truncation
// advances via `readCborPos` so callers avoid allocating a `[val, pos]` tuple
let readCborPos = 0;

const readCborUint16 = (buf: Uint8Array, p: number, len: number, major: number): number => {
	if (p >= len) {
		return -1;
	}

	const prelude = buf[p++]!;
	if (prelude >> 5 !== major) {
		return -1;
	}

	const info = prelude & 0x1f;
	if (info < 24) {
		readCborPos = p;
		return info;
	}
	if (info === 24) {
		if (p >= len) {
			return -1;
		}
		const val = buf[p++]!;
		if (val < 24) {
			return -1;
		}
		readCborPos = p;
		return val;
	}
	if (info === 25) {
		if (p + 2 > len) {
			return -1;
		}
		const val = (buf[p++]! << 8) | buf[p++]!;
		if (val < 256) {
			return -1;
		}
		readCborPos = p;
		return val;
	}

	return -1;
};

const cborUintHeaderSize = (val: number): number => {
	return val < 24 ? 1 : val < 256 ? 2 : 3;
};

const writeCborHeader = (out: Uint8Array, p: number, majorShift: number, val: number): number => {
	if (val < 24) {
		out[p++] = majorShift | val;
	} else if (val < 256) {
		out[p++] = majorShift | 24;
		out[p++] = val;
	} else {
		out[p++] = majorShift | 25;
		out[p++] = val >>> 8;
		out[p++] = val & 0xff;
	}

	return p;
};

// copies a 36-byte CID out of `buf` into a detached Uint8Array (avoids Node Buffer.slice views)
const copyCidBytes = (buf: Uint8Array, start: number): Uint8Array => {
	return u8Slice.call(buf, start, start + 36);
};

// decodes canonical DAG-CBOR MST nodes (`{ e: [{ k, p, t, v }...], l }`) without intermediate objects;
// returns null on any non-standard or invalid input so `deserializeNodeSlow` produces exact errors
const deserializeNodeFast = (buf: Uint8Array, validateHeights: boolean): MSTNode | null => {
	const len = buf.length;
	// smallest valid node is `{ e: [], l: null }` = 7 bytes
	if (len < 7 || buf[0] !== 0xa2 || buf[1] !== 0x61 || buf[2] !== 0x65) {
		return null;
	}

	const count = readCborUint16(buf, 3, len, 4);
	if (count < 0 || count > MAX_NODE_ENTRIES) {
		return null;
	}

	let p = readCborPos;

	// keep arrays packed (avoid HOLEY_ELEMENTS from `new Array(count)`)
	const keys: string[] = [];
	const values: CidLink[] = [];
	const subtrees: (CidLink | null)[] = [null];

	let prevKey = '';
	let prevSlash = -1;
	let expectedHeight: number | undefined;

	for (let i = 0; i < count; i++) {
		// minimum entry size: map(4) + "k" + bstr(0) + "p" + uint(0) + "t" + null + "v" + cid(41) = 53 bytes
		if (p + 53 > len || buf[p] !== 0xa4 || buf[p + 1] !== 0x61 || buf[p + 2] !== 0x6b) {
			return null;
		}

		const kLen = readCborUint16(buf, p + 3, len, 2);
		if (kLen < 0) {
			return null;
		}

		const kStart = readCborPos;
		p = kStart + kLen;
		if (p + 49 > len || buf[p] !== 0x61 || buf[p + 1] !== 0x70) {
			return null;
		}

		const prevLen = prevKey.length;
		const prefixLen = readCborUint16(buf, p + 2, len, 0);
		if (prefixLen < 0 || prefixLen > prevLen) {
			return null;
		}
		p = readCborPos;

		// new key is `KEY_BUF[0..prefixLen] + suffix`: maximal prefix and strict ascending order hold iff
		// `suffix` is non-empty and, when `prefixLen < prevLen`, its first byte is strictly greater than `prevKey[prefixLen]`
		if (i > 0 && (kLen === 0 || (prefixLen < prevLen && buf[kStart]! <= KEY_BUF[prefixLen]!))) {
			return null;
		}

		const keyLen = prefixLen + kLen;
		if (keyLen < 3 || keyLen > 1024) {
			return null;
		}

		let curSlash = prevSlash !== -1 && prevSlash < prefixLen ? prevSlash : -1;
		for (let j = 0; j < kLen; j++) {
			const b = buf[kStart + j]!;
			const cls = KEY_CHAR_LUT[b]!;
			if (cls === 0) {
				return null;
			}
			if (cls === 2) {
				if (curSlash !== -1) {
					return null;
				}
				curSlash = prefixLen + j;
			}
			KEY_BUF[prefixLen + j] = b;
		}

		if (curSlash <= 0 || curSlash >= keyLen - 1) {
			return null;
		}

		if (validateHeights) {
			const height = getKeyHeightBytes(KEY_BUF.subarray(0, keyLen));
			expectedHeight ??= height;
			if (height !== expectedHeight) {
				return null;
			}
		}

		const suffix = decodeUtf8From(buf, kStart, kLen);
		const key = prefixLen === 0 ? suffix : prevKey.slice(0, prefixLen) + suffix;

		if (p + 46 > len || buf[p] !== 0x61 || buf[p + 1] !== 0x74) {
			return null;
		}
		p += 2;

		let tLink: CidLink | null;
		if (buf[p] === 0xf6) {
			tLink = null;
			p += 1;
		} else if (p + 41 <= len && isDagCborCidTag(buf, p)) {
			tLink = new CID.CidLinkWrapper(copyCidBytes(buf, p + 5));
			p += 41;
		} else {
			return null;
		}

		if (p + 43 > len || buf[p] !== 0x61 || buf[p + 1] !== 0x76 || !isDagCborCidTag(buf, p + 2)) {
			return null;
		}
		const vLink = new CID.CidLinkWrapper(copyCidBytes(buf, p + 7));
		p += 43;

		keys.push(key);
		values.push(vLink);
		subtrees.push(tLink);
		prevKey = key;
		prevSlash = curSlash;
	}

	if (p + 3 > len || buf[p] !== 0x61 || buf[p + 1] !== 0x6c) {
		return null;
	}
	p += 2;

	if (buf[p] === 0xf6) {
		subtrees[0] = null;
		p += 1;
	} else if (p + 41 === len && isDagCborCidTag(buf, p)) {
		subtrees[0] = new CID.CidLinkWrapper(copyCidBytes(buf, p + 5));
		p += 41;
	} else {
		return null;
	}

	if (p !== len) {
		return null;
	}

	return MSTNode._trusted(keys, values, subtrees, validateHeights ? (expectedHeight ?? null) : undefined);
};

const isDecodedTreeEntry = (value: unknown): value is TreeEntry => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof TreeEntry, unknown>> = value;

	return (
		typeof obj.p === 'number' &&
		obj.k instanceof CBOR.BytesWrapper &&
		obj.v instanceof CID.CidLinkWrapper &&
		(obj.t === null || obj.t instanceof CID.CidLinkWrapper)
	);
};

const isDecodedNodeData = (value: unknown): value is NodeData => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof NodeData, unknown>> = value;

	return (
		(obj.l === null || obj.l instanceof CID.CidLinkWrapper) &&
		Array.isArray(obj.e) &&
		obj.e.every(isDecodedTreeEntry)
	);
};

const deserializeNodeSlow = (
	bytes: Uint8Array,
	validateHeights: boolean,
	cidRef?: CidLink | CID.Cid,
): MSTNode => {
	const node = CBOR.decode(bytes);
	if (!isDecodedNodeData(node)) {
		throw new InvalidMstNodeError(`malformed mst node; invalid structure`, formatCidRef(cidRef));
	}

	const entries = node.e;
	if (entries.length > MAX_NODE_ENTRIES) {
		throw new InvalidMstNodeError(
			`mst node has too many entries; count=${entries.length}`,
			formatCidRef(cidRef),
		);
	}

	const keys: string[] = [];
	const values: CidLink[] = [];
	const subtrees: (CidLink | null)[] = [node.l];

	let prevKey = '';
	let expectedHeight: number | undefined;

	for (let i = 0, len = entries.length; i < len; i++) {
		const entry = entries[i]!;
		const key = decodeMstKey(prevKey, entry);

		if (validateHeights) {
			const height = getKeyHeight(key);
			expectedHeight ??= height;

			if (height !== expectedHeight) {
				throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`, formatCidRef(cidRef));
			}
		}

		keys.push(key);
		values.push(entry.v);
		subtrees.push(entry.t);

		prevKey = key;
	}

	return MSTNode._trusted(keys, values, subtrees, validateHeights ? (expectedHeight ?? null) : undefined);
};

const writeCidTag = (out: Uint8Array, p: number, rawCid: Uint8Array): number => {
	out[p] = 0xd8;
	out[p + 1] = 0x2a;
	out[p + 2] = 0x58;
	out[p + 3] = 0x25;
	out[p + 4] = 0x00;
	out.set(rawCid, p + 5);
	return p + 41;
};

const serializeNodeFast = (
	keys: readonly string[],
	values: readonly CidLink[],
	subtrees: readonly (CidLink | null)[],
): Uint8Array<ArrayBuffer> | null => {
	const count = keys.length;
	if (count > MAX_NODE_ENTRIES) {
		return null;
	}

	const left = subtrees[0]!;
	const leftBytes = left !== null ? CID.toLinkBytes(left) : null;
	if (leftBytes !== null && leftBytes.length !== 36) {
		return null;
	}

	// retain decoded CID bytes from pass 1 so plain `{ $link }` CIDs are not base32-decoded twice
	const valueBytes: Uint8Array[] = [];
	const subtreeBytes: (Uint8Array | null)[] = [];

	let size = 3 + cborUintHeaderSize(count) + 2 + (leftBytes === null ? 1 : 41);
	let prevKey = '';

	for (let i = 0; i < count; i++) {
		const key = keys[i]!;
		const keyLen = key.length;
		const pLen = commonPrefixLength(prevKey, key);
		const sLen = keyLen - pLen;
		PREFIX_SCRATCH[i] = pLen;

		for (let j = pLen; j < keyLen; j++) {
			if (key.charCodeAt(j) > 0x7f) {
				return null;
			}
		}

		const t = subtrees[i + 1]!;
		const tRaw = t !== null ? CID.toLinkBytes(t) : null;
		if (tRaw !== null && tRaw.length !== 36) {
			return null;
		}

		const vRaw = CID.toLinkBytes(values[i]!);
		if (vRaw.length !== 36) {
			return null;
		}

		subtreeBytes.push(tRaw);
		valueBytes.push(vRaw);

		size +=
			3 +
			cborUintHeaderSize(sLen) +
			sLen +
			2 +
			cborUintHeaderSize(pLen) +
			2 +
			(tRaw === null ? 1 : 41) +
			2 +
			41;

		prevKey = key;
	}

	const out = new Uint8Array(size);
	let p = 0;

	out[p++] = 0xa2;
	out[p++] = 0x61;
	out[p++] = 0x65;
	p = writeCborHeader(out, p, 0x80, count);

	for (let i = 0; i < count; i++) {
		const key = keys[i]!;
		const pLen = PREFIX_SCRATCH[i]!;
		const keyLen = key.length;
		const sLen = keyLen - pLen;

		out[p++] = 0xa4;
		out[p++] = 0x61;
		out[p++] = 0x6b;
		p = writeCborHeader(out, p, 0x40, sLen);

		for (let j = pLen; j < keyLen; j++) {
			out[p++] = key.charCodeAt(j);
		}

		out[p++] = 0x61;
		out[p++] = 0x70;
		p = writeCborHeader(out, p, 0x00, pLen);

		out[p++] = 0x61;
		out[p++] = 0x74;
		const tRaw = subtreeBytes[i]!;
		if (tRaw === null) {
			out[p++] = 0xf6;
		} else {
			p = writeCidTag(out, p, tRaw);
		}

		out[p++] = 0x61;
		out[p++] = 0x76;
		p = writeCidTag(out, p, valueBytes[i]!);
	}

	out[p++] = 0x61;
	out[p++] = 0x6c;
	if (leftBytes === null) {
		out[p++] = 0xf6;
	} else {
		p = writeCidTag(out, p, leftBytes);
	}

	return out;
};

const serializeNodeSlow = (node: MSTNode): Uint8Array<ArrayBuffer> => {
	const keys = node.keys;
	const values = node.values;
	const subtrees = node.subtrees;

	const e: TreeEntry[] = [];
	let prevKey = '';

	for (let idx = 0, len = keys.length; idx < len; idx++) {
		const key = keys[idx]!;
		const prefixLen = commonPrefixLength(prevKey, key);
		const suffix = key.slice(prefixLen);

		e.push({
			k: CBOR.toBytes(encodeKey(suffix)),
			p: prefixLen,
			t: subtrees[idx + 1]!,
			v: values[idx]!,
		});

		prevKey = key;
	}

	const n: NodeData = {
		l: subtrees[0]!,
		e: e,
	};

	return CBOR.encode(n);
};

// #endregion
