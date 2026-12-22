import { expect, it } from 'vitest';

import { VALUE_CID, keyAtHeight } from '../_test-util/mst.ts';
import { InvalidMstNodeError } from '../errors.ts';

import { MSTNode } from './node.ts';
import { childPosition, rootPosition, validateNodeBounds, validateNodeHeight } from './position.ts';

const leafAt = (collection: string, height: number): MSTNode => {
	return MSTNode.create([keyAtHeight(collection, height)], [VALUE_CID], [null, null]);
};

it('derives child positions from the surrounding keys', () => {
	const root = leafAt('b.col', 2);
	const position = rootPosition(root);
	expect(position.height).toBe(2);

	const left = childPosition(root, position, 0);
	const right = childPosition(root, position, 1);
	expect(left).toEqual({ height: 1, lpath: position.lpath, rpath: root.keys[0] });
	expect(right).toEqual({ height: 1, lpath: root.keys[0], rpath: position.rpath });

	// keyless nodes pass on their own bounds
	const keyless = MSTNode.create([], [], [VALUE_CID]);
	expect(childPosition(keyless, left, 0)).toEqual({ ...left, height: 0 });

	expect(() => rootPosition(keyless)).toThrow(InvalidMstNodeError);
});

it('validates nodes against their position', () => {
	const root = leafAt('b.col', 1);
	const left = childPosition(root, rootPosition(root), 0);
	const right = childPosition(root, rootPosition(root), 1);

	expect(() => validateNodeBounds(leafAt('a.col', 0), left)).not.toThrow();
	expect(() => validateNodeBounds(leafAt('c.col', 0), right)).not.toThrow();

	expect(() => validateNodeBounds(MSTNode.empty(), left)).toThrow(/cannot be empty/);
	expect(() => validateNodeBounds(leafAt('c.col', 0), left)).toThrow(/upper bound/);
	expect(() => validateNodeBounds(leafAt('a.col', 0), right)).toThrow(/lower bound/);

	const below = childPosition(leafAt('a.col', 0), left, 0);
	expect(() => validateNodeBounds(MSTNode.create([], [], [VALUE_CID]), below)).toThrow(/below height 0/);

	expect(() => validateNodeHeight(leafAt('a.col', 0), left)).not.toThrow();
	expect(() => validateNodeHeight(leafAt('a.col', 2), left)).toThrow(/inconsistent mst subtree height/);
});
