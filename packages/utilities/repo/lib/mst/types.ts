import { type Bytes, isBytes } from '@atcute/cbor';
import { type CidLink, isCidLink } from '@atcute/cid';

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
