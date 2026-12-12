import { type Bytes, isBytes } from '@atcute/cbor';
import { type CidLink, isCidLink } from '@atcute/cid';

import type { BlockMap } from '../storage.ts';

/** serialized MST node entry */
export interface TreeEntry {
	/** prefix length shared with the previous entry */
	p: number;
	/** key suffix bytes */
	k: Bytes;
	/** value CID */
	v: CidLink;
	/** right subtree CID, or null */
	t: CidLink | null;
}

/**
 * checks if a value is a {@link TreeEntry}
 *
 * @param value value to check
 * @returns true if valid
 */
export const isTreeEntry = (value: unknown): value is TreeEntry => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof TreeEntry, unknown>> = value;

	return (
		typeof obj.p === 'number' && isBytes(obj.k) && isCidLink(obj.v) && (obj.t === null || isCidLink(obj.t))
	);
};

/** serialized MST node data */
export interface NodeData {
	/** left subtree CID, or null */
	l: CidLink | null;
	/** ordered entries */
	e: TreeEntry[];
}

/**
 * checks if a value is {@link NodeData}
 *
 * @param value value to check
 * @returns true if valid
 */
export const isNodeData = (value: unknown): value is NodeData => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof NodeData, unknown>> = value;

	return (obj.l === null || isCidLink(obj.l)) && Array.isArray(obj.e) && obj.e.every(isTreeEntry);
};

/** options for opening an `Mst` or `AsyncMst` */
export interface MstOptions {
	/**
	 * verify loaded blocks against their CIDs
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
	/**
	 * skip validating that keys are at the right height, which requires hashing every one of them
	 *
	 * their order is validated regardless. only enable this for trees that were validated before being stored.
	 *
	 * @default false
	 */
	trusted?: boolean;
	/**
	 * maximum decoded MST nodes to cache
	 *
	 * @default 1024
	 */
	cacheSize?: number;
}

/** range options for iterating MST entries (`prefix` intersects with `gt`/`gte`/`lt`/`lte`) */
export interface MstRangeOptions {
	/** key prefix filter */
	prefix?: string;
	/** exclusive lower bound */
	gt?: string;
	/** inclusive lower bound */
	gte?: string;
	/** exclusive upper bound */
	lt?: string;
	/** inclusive upper bound */
	lte?: string;
	/** iterate in descending key order */
	reverse?: boolean;
	/** maximum entries to yield */
	limit?: number;
}

/** write operation for `Mst.apply` and `AsyncMst.apply` */
export type MstWriteOp =
	| {
			action: 'set';
			/** MST key (`collection/rkey`) */
			key: string;
			/** record value CID */
			value: CidLink;
	  }
	| {
			action: 'delete';
			/** MST key (`collection/rkey`) */
			key: string;
	  };

/** result of applying write operations to an MST */
export interface MstApplyResult<TTree> {
	/** new MST root CID */
	root: CidLink;
	/** handle over an overlay of `newBlocks` on the original source */
	tree: TTree;
	/** newly created MST node blocks */
	newBlocks: BlockMap;
	/** replaced or removed MST node CIDs */
	removedNodes: CidLink[];
}

/** record-level difference between two MST states */
export type RecordDelta =
	| {
			action: 'create';
			/** MST key (`collection/rkey`) */
			key: string;
			/** record value CID */
			value: CidLink;
	  }
	| {
			action: 'update';
			/** MST key (`collection/rkey`) */
			key: string;
			/** previous record value CID */
			prev: CidLink;
			/** updated record value CID */
			value: CidLink;
	  }
	| {
			action: 'delete';
			/** MST key (`collection/rkey`) */
			key: string;
			/** deleted record value CID */
			prev: CidLink;
	  };

/** result of diffing two MST states */
export interface MstDiffResult {
	/** MST node blocks in target but not base */
	newBlocks: BlockMap;
	/** MST node CIDs in base but not target */
	removedNodes: CidLink[];
	/** record-level changes sorted by key */
	ops: RecordDelta[];
}

/** result of building a single-key MST proof */
export interface MstProofResult {
	/** record value CID, or null if absent */
	value: CidLink | null;
	/** MST node blocks along the descended path */
	blocks: BlockMap;
}
