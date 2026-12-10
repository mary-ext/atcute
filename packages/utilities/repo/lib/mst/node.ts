import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { InvalidMstNodeError } from '../errors.ts';

import { MAX_NODE_ENTRIES, assertMstKey, decodeMstKey, encodeKey, getKeyHeight } from './key.ts';
import { type NodeData, type TreeEntry, isNodeData } from './types.ts';

/**
 * represents a node in a Merkle Search Tree (MST), storing sorted keys, their associated record value CIDs,
 * and child subtree pointers
 */
export class MSTNode {
	/**
	 * cached height of this node in the tree
	 *
	 * @internal
	 */
	_height: number | null | undefined;
	/**
	 * cached CID for this node
	 *
	 * @internal
	 */
	_cid: CidLink | undefined;
	/**
	 * cached serialized DAG-CBOR bytes for this node
	 *
	 * @internal
	 */
	_bytes: Uint8Array<ArrayBuffer> | undefined;

	/** sorted array of keys stored in this node */
	readonly keys: readonly string[];
	/** array of value CIDs corresponding to each key */
	readonly values: readonly CidLink[];
	/** array of subtree CIDs (length is `keys.length + 1`) */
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
	 * creates a new MST node with structural, key, sort-order, and height validation
	 *
	 * @param keys sorted array of valid MST keys at the same height
	 * @param values array of value CIDs corresponding to `keys`
	 * @param subtrees array of subtree CIDs (length must be `keys.length + 1`)
	 * @returns a new validated MST node
	 * @throws {InvalidMstNodeError} if node structure, sort order, entry count, or key heights are invalid
	 * @throws {InvalidMstKeyError} if any key is not a valid MST key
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
	 * @param height shared key height, required for nonempty keys and ignored otherwise
	 * @returns a new unvalidated MST node
	 * @internal
	 */
	static _trusted(
		keys: readonly string[],
		values: readonly CidLink[],
		subtrees: readonly (CidLink | null)[],
		height: number | null,
	): MSTNode {
		const node = new MSTNode(keys, values, subtrees);

		// height distinguishes empty trees (0) from keyless intermediate nodes (null)
		if (keys.length > 0) {
			node._height = height;
		}

		return node;
	}

	/**
	 * returns the canonical empty MST node
	 *
	 * @returns the empty MST node
	 */
	static empty(): MSTNode {
		if (emptyNode === undefined) {
			emptyNode = MSTNode._trusted([], [], [null], 0);
			emptyNode._cid = EMPTY_NODE_CID;
		}
		return emptyNode;
	}

	/**
	 * deserializes an MST node from DAG-CBOR bytes with full structural validation
	 *
	 * @param bytes DAG-CBOR-encoded node data
	 * @returns the deserialized MST node
	 * @throws {InvalidMstNodeError} if the bytes do not represent a valid MST node
	 * @throws {InvalidMstKeyError} if any decoded key is not a valid MST key
	 */
	static deserialize(bytes: Uint8Array): MSTNode {
		const node = CBOR.decode(bytes);
		if (!isNodeData(node)) {
			throw new InvalidMstNodeError(`malformed mst node; invalid structure`);
		}

		const entries = node.e;
		if (entries.length > MAX_NODE_ENTRIES) {
			throw new InvalidMstNodeError(`mst node has too many entries; count=${entries.length}`);
		}

		const keys: string[] = [];
		const values: CidLink[] = [];
		const subtrees: (CidLink | null)[] = [node.l];

		let prevKey = '';
		let expectedHeight: number | undefined;

		for (let i = 0, len = entries.length; i < len; i++) {
			const entry = entries[i]!;
			const key = decodeMstKey(prevKey, entry);

			const height = getKeyHeight(key);
			expectedHeight ??= height;

			if (height !== expectedHeight) {
				throw new InvalidMstNodeError(`malformed mst node; inconsistent key heights`);
			}

			keys.push(key);
			values.push(entry.v);
			subtrees.push(entry.t);

			prevKey = key;
		}

		return MSTNode._trusted(keys, values, subtrees, expectedHeight ?? null);
	}

	/** whether the node is empty (no keys and no subtrees) */
	get isEmpty(): boolean {
		return this.subtrees.length === 1 && this.subtrees[0] === null;
	}

	/** lazily computed and cached DAG-CBOR bytes with prefix compression */
	get bytes(): Uint8Array<ArrayBuffer> {
		let bytes = this._bytes;
		if (bytes === undefined) {
			const keys = this.keys;
			const values = this.values;
			const subtrees = this.subtrees;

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

			this._bytes = bytes = CBOR.encode(n);
		}

		return bytes;
	}

	/** lazily computed and cached CID link for this node */
	get cid(): CidLink {
		let cid = this._cid;
		if (cid === undefined) {
			this._cid = cid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, this.bytes));
		}

		return cid;
	}

	/** lazily computed and cached height of this node, or null for keyless intermediate nodes */
	get height(): number | null {
		let height = this._height;
		if (height === undefined) {
			const keys = this.keys;

			if (this.isEmpty) {
				height = 0;
			} else if (keys.length > 0) {
				height = getKeyHeight(keys[0]!);
			} else {
				height = null;
			}

			this._height = height;
		}

		return height;
	}

	/**
	 * returns the node's height, throwing if it is indeterminate (a keyless intermediate node)
	 *
	 * @returns the node height
	 * @throws {InvalidMstNodeError} if the node height is indeterminate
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
	 * @param key the key to search for
	 * @returns index in `[0, keys.length]`
	 */
	lowerBound(key: string): number {
		const keys = this.keys;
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
	}

	/**
	 * returns the node's CID if non-empty, or null if empty
	 *
	 * @returns the node CID or null
	 * @internal
	 */
	_toNullable(): CidLink | null {
		return this.isEmpty ? null : this.cid;
	}
}

let emptyNode: MSTNode | undefined;

const EMPTY_NODE_CID_BYTES = /* @__PURE__ */ new Uint8Array([
	0x01, 0x71, 0x12, 0x20, 0x9d, 0xfe, 0xfe, 0x61, 0xdd, 0x76, 0xea, 0x3d, 0xca, 0xe5, 0x02, 0x38, 0x80, 0xb0,
	0x83, 0x79, 0xd5, 0x7a, 0xdf, 0x20, 0x48, 0x2d, 0x6f, 0xdb, 0xe2, 0x75, 0x92, 0x89, 0xf6, 0x47, 0x67, 0x7b,
]);

/** CID of the canonical empty MST node (`bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm`) */
export const EMPTY_NODE_CID: CidLink = /* @__PURE__ */ new CID.CidLinkWrapper(EMPTY_NODE_CID_BYTES);

const commonPrefixLength = (a: string, b: string): number => {
	let idx = 0;
	for (const len = Math.min(a.length, b.length); idx < len; idx++) {
		if (a[idx] !== b[idx]) {
			break;
		}
	}

	return idx;
};
