import type { CidLink } from '@atcute/cid';

import { InvalidMstNodeError } from '../errors.ts';
import { BlockMap } from '../storage.ts';

import { MAX_NODE_ENTRIES, assertMstKey, getKeyHeight } from './key.ts';
import { EMPTY_NODE_CID, MSTNode } from './node.ts';

interface OpenLayer {
	keys: string[];
	values: CidLink[];
	subtrees: (CidLink | null)[];
}

/** result returned by {@link buildMstFromEntries} */
export interface BuiltMst {
	/** root MST node CID */
	root: CidLink;
	/** MST node blocks in the tree */
	blocks: BlockMap;
}

/**
 * builds an MST from `[key, value]` entries in strictly ascending key order
 *
 * @param entries iterable of `[key, value]` pairs sorted in strictly ascending order
 * @returns root CID and MST node blocks
 * @throws {InvalidMstKeyError} if any key is invalid
 * @throws {InvalidMstNodeError} if entries are out of order, duplicated, or exceed `MAX_NODE_ENTRIES`
 */
export const buildMstFromEntries = (entries: Iterable<readonly [key: string, value: CidLink]>): BuiltMst => {
	const blocks = new BlockMap();
	const layers: (OpenLayer | undefined)[] = [];

	let prevKey = '';
	let count = 0;

	const flushBelow = (targetHeight: number): CidLink | null => {
		let childCid: CidLink | null = null;

		for (let level = 0; level < targetHeight; level++) {
			const open = layers[level];
			layers[level] = undefined;

			if (open !== undefined) {
				open.subtrees.push(childCid);

				const node = MSTNode._trusted(open.keys, open.values, open.subtrees, level);
				const cid = node.cid;
				blocks.set(cid, node.bytes);
				childCid = cid;
			} else if (childCid !== null) {
				const node = MSTNode._trusted([], [], [childCid], null);
				const cid = node.cid;
				blocks.set(cid, node.bytes);
				childCid = cid;
			}
		}

		return childCid;
	};

	for (const [key, value] of entries) {
		assertMstKey(key);

		if (count > 0 && key <= prevKey) {
			throw new InvalidMstNodeError(`entries must be in strictly ascending key order; key=${key}`);
		}
		prevKey = key;
		count++;

		const height = getKeyHeight(key);
		const leftSubtree = flushBelow(height);

		let layer = layers[height];
		if (layer === undefined) {
			layer = { keys: [], values: [], subtrees: [] };
			layers[height] = layer;
		}

		if (layer.keys.length >= MAX_NODE_ENTRIES) {
			throw new InvalidMstNodeError(`mst node has too many entries; count=${layer.keys.length + 1}`);
		}

		layer.subtrees.push(leftSubtree);
		layer.keys.push(key);
		layer.values.push(value);
	}

	if (count === 0) {
		blocks.set(EMPTY_NODE_CID, MSTNode.empty().bytes);
		return { root: EMPTY_NODE_CID, blocks };
	}

	// flush all open layers through the highest populated layer (the tree root)
	const root = flushBelow(layers.length)!;
	return { root, blocks };
};
