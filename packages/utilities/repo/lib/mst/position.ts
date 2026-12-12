import { InvalidMstNodeError } from '../errors.ts';

import { PATH_MAX, PATH_MIN } from './key.ts';
import type { MSTNode } from './node.ts';

/**
 * where a node sits within a tree
 *
 * @internal
 */
export interface NodePosition {
	/** height of the node */
	readonly height: number;
	/** exclusive lower bound of keys in the node */
	readonly lpath: string;
	/** exclusive upper bound of keys in the node */
	readonly rpath: string;
}

/**
 * returns the position of a root node
 *
 * @param root root node
 * @returns position of the root
 * @throws {InvalidMstNodeError} if the root is a keyless intermediate node
 * @internal
 */
export const rootPosition = (root: MSTNode): NodePosition => {
	return { height: root.requireHeight(), lpath: PATH_MIN, rpath: PATH_MAX };
};

/**
 * returns the position of a node's child
 *
 * @param parent parent node
 * @param position position of the parent
 * @param idx index within the parent's subtrees
 * @returns position of the child
 * @internal
 */
export const childPosition = (
	parent: { readonly keys: readonly string[] },
	position: NodePosition,
	idx: number,
): NodePosition => {
	const keys = parent.keys;

	return {
		height: position.height - 1,
		lpath: idx === 0 ? position.lpath : keys[idx - 1]!,
		rpath: idx === keys.length ? position.rpath : keys[idx]!,
	};
};

/**
 * validates that a non-root node could be at a position based on the order of its keys alone
 *
 * this also guards full traversals against nodes that are linked more than once. every subtree contains at
 * least one key, and that key can't be within the bounds of two different positions.
 *
 * @param node node to validate
 * @param position expected position
 * @throws {InvalidMstNodeError} if the node is empty, below height 0, or has keys out of bounds
 * @internal
 */
export const validateNodeBounds = (node: MSTNode, position: NodePosition): void => {
	if (node.isEmpty) {
		throw new InvalidMstNodeError(`non-root mst node cannot be empty`, node.cid.$link);
	}
	if (position.height < 0) {
		throw new InvalidMstNodeError(`mst subtree below height 0`, node.cid.$link);
	}

	const keys = node.keys;
	if (keys.length > 0) {
		const firstKey = keys[0]!;
		if (firstKey <= position.lpath) {
			throw new InvalidMstNodeError(
				`mst child key violates lower bound; key=${firstKey}; lpath=${position.lpath}`,
				node.cid.$link,
			);
		}

		const lastKey = keys[keys.length - 1]!;
		if (lastKey >= position.rpath) {
			throw new InvalidMstNodeError(
				`mst child key violates upper bound; key=${lastKey}; rpath=${position.rpath}`,
				node.cid.$link,
			);
		}
	}
};

/**
 * validates that a node's height matches its position, only looking at its first key
 *
 * @param node node to validate
 * @param position expected position
 * @throws {InvalidMstNodeError} if the heights do not match
 * @internal
 */
export const validateNodeHeight = (node: MSTNode, position: NodePosition): void => {
	const height = node.height;
	if (height !== null && height !== position.height) {
		throw new InvalidMstNodeError(
			`inconsistent mst subtree height; got=${height}; expected=${position.height}`,
			node.cid.$link,
		);
	}
};

/**
 * validates that a non-root node could be at a position
 *
 * @param node node to validate
 * @param position expected position
 * @param options validation options
 * @throws {InvalidMstNodeError} if the node is empty, below height 0, out of bounds, or at the wrong height
 * @internal
 */
export const validateChildNode = (
	node: MSTNode,
	position: NodePosition,
	options: {
		/** skip validating the node's height */
		trusted: boolean;
	},
): void => {
	validateNodeBounds(node, position);
	if (!options.trusted) {
		validateNodeHeight(node, position);
	}
};
