import { type Bytes, isBytes } from '@atcute/cbor';
import { type CidLink, isCidLink } from '@atcute/cid';

import type { BlockMap } from '../storage.ts';

/** single entry in a serialized MST node */
export interface TreeEntry {
	/** prefix length shared with the previous entry */
	p: number;
	/** key suffix bytes after removing the shared prefix */
	k: Bytes;
	/** record value CID */
	v: CidLink;
	/** right subtree CID, or null */
	t: CidLink | null;
}

/**
 * checks if a value is a {@link TreeEntry}
 *
 * @param value value to check
 * @returns true if value is a {@link TreeEntry}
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

/** serialized DAG-CBOR structure of an MST node */
export interface NodeData {
	/** left subtree CID, or null */
	l: CidLink | null;
	/** ordered list of entries */
	e: TreeEntry[];
}

/**
 * checks if a value is {@link NodeData}
 *
 * @param value value to check
 * @returns true if value is {@link NodeData}
 */
export const isNodeData = (value: unknown): value is NodeData => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof NodeData, unknown>> = value;

	return (obj.l === null || isCidLink(obj.l)) && Array.isArray(obj.e) && obj.e.every(isTreeEntry);
};

/** options for opening an {@link Mst} or {@link AsyncMst} */
export interface MstOptions {
	/**
	 * verify loaded blocks against their CIDs
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
	/**
	 * skip structural validation during traversal
	 *
	 * @default false
	 */
	trusted?: boolean;
	/**
	 * maximum number of decoded MST nodes to cache
	 *
	 * @default 1024
	 */
	cacheSize?: number;
}

/** range options for iterating MST entries */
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
	/** maximum number of entries to yield */
	limit?: number;
}

/** write operation for {@link Mst.apply} and {@link AsyncMst.apply} */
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
	/** resulting root MST node CID */
	root: CidLink;
	/** read-only MST handle backed by an overlay of `newBlocks` over the original source */
	tree: TTree;
	/** MST node blocks created by this batch */
	newBlocks: BlockMap;
	/** MST node CIDs replaced or removed by this batch */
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
	/** MST node blocks present in target but not base */
	newBlocks: BlockMap;
	/** MST node CIDs present in base but not target */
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
