import { type Bytes, isBytes } from '@atcute/cbor';
import { type CidLink, isCidLink } from '@atcute/cid';

import type { BlockMap } from '../storage.ts';

/** represents a single entry in an MST node */
export interface TreeEntry {
	/** count of bytes shared with previous TreeEntry in this node (if any) */
	p: number;
	/** remainder of key for this TreeEntry, after prefix length bytes have been removed */
	k: Bytes;
	/** link to the record value for this key */
	v: CidLink;
	/** link to a sub-tree node at a lower level with keys sorting after this entry and before the next */
	t: CidLink | null;
}

/**
 * validates that an unknown value is a valid TreeEntry
 *
 * @param value the value to check
 * @returns true if value is a TreeEntry, false otherwise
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

/** represents the serialized DAG-CBOR data structure of an MST node */
export interface NodeData {
	/** link to sub-tree node on a lower level with all keys sorting before keys at this node */
	l: CidLink | null;
	/** ordered list of TreeEntry objects */
	e: TreeEntry[];
}

/**
 * validates that an unknown value is valid NodeData
 *
 * @param value the value to check
 * @returns true if value is NodeData, false otherwise
 */
export const isNodeData = (value: unknown): value is NodeData => {
	if (value === null || typeof value !== 'object') {
		return false;
	}

	const obj: Partial<Record<keyof NodeData, unknown>> = value;

	return (obj.l === null || isCidLink(obj.l)) && Array.isArray(obj.e) && obj.e.every(isTreeEntry);
};

/** options for opening an {@link Mst} or {@link AsyncMst} handle */
export interface MstOptions {
	/**
	 * verify each loaded block's bytes against its CID; set false for trusted local storage
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
	/**
	 * skip structural height and cross-node key bound checks during traversal; set true only for trusted
	 * storage
	 *
	 * @default false
	 */
	trusted?: boolean;
	/**
	 * maximum number of decoded MST nodes to retain in the shared LRU read cache
	 *
	 * @default 1024
	 */
	cacheSize?: number;
}

/** mutation operation applied to an MST */
export type MstWriteOp =
	| {
			type: 'set';
			/** full MST key (`collection/rkey`) */
			key: string;
			/** record value CID */
			value: CidLink;
	  }
	| {
			type: 'delete';
			/** full MST key (`collection/rkey`) */
			key: string;
	  };

/** record-level difference between two MST states */
export type RecordDelta =
	| {
			type: 'create';
			/** full MST key (`collection/rkey`) */
			key: string;
			/** newly inserted value CID */
			value: CidLink;
	  }
	| {
			type: 'update';
			/** full MST key (`collection/rkey`) */
			key: string;
			/** previous value CID */
			prev: CidLink;
			/** updated value CID */
			value: CidLink;
	  }
	| {
			type: 'delete';
			/** full MST key (`collection/rkey`) */
			key: string;
			/** deleted value CID */
			prev: CidLink;
	  };

/** result of diffing two MST states */
export interface MstDiffResult {
	/** newly created MST node blocks reachable in target but not base */
	newBlocks: BlockMap;
	/** deduplicated MST node CIDs reachable in base but not target (eligible for GC) */
	removedNodes: CidLink[];
	/** record-level changes between base and target, sorted by key */
	ops: RecordDelta[];
}

/** result of building a single-key inclusion/exclusion proof */
export interface MstProofResult {
	/** record value CID if key exists, or null if absent */
	value: CidLink | null;
	/** MST node blocks along the descended path */
	blocks: BlockMap;
}
