import type { CidLink } from '@atcute/cid';

import { InvalidMstNodeError } from '../errors.ts';
import { Stack } from '../utils/stack.ts';

import { MAX_MST_DEPTH } from './key.ts';
import type { MSTNode } from './node.ts';

/** represents a single frame in the {@link NodeWalker} traversal stack */
export interface StackFrame {
	/** current MST node */
	node: MSTNode;
	/** exclusive left boundary path for this frame */
	lpath: string;
	/** exclusive right boundary path for this frame */
	rpath: string;
	/** current cursor index within `node.subtrees` */
	idx: number;
}

/** options for constructing a {@link NodeWalker} */
export interface NodeWalkerOptions {
	/** exclusive left boundary path (defaults to `NodeWalker.PATH_MIN`) */
	lpath?: string;
	/** exclusive right boundary path (defaults to `NodeWalker.PATH_MAX`) */
	rpath?: string;
	/** pre-computed root height (required when walking a keyless intermediate subtree) */
	rootHeight?: number;
}

/**
 * sans-I/O synchronous cursor over MST nodes. callers supply loaded child nodes via {@link down}, enabling
 * both synchronous and asynchronous tree implementations to share traversal and structural validation logic.
 *
 * recall {@link MSTNode} layout:
 *
 *     keys:     lpath (0, 1, 2, 3) rpath
 *     values:         (0, 1, 2, 3)
 *     subtrees:      (0, 1, 2, 3, 4)
 */
export class NodeWalker {
	/** string that compares less than every legal MST key */
	static readonly PATH_MIN = '';
	/** string that compares greater than every legal MST key */
	static readonly PATH_MAX = '\xff';

	#stack: Stack<StackFrame>;

	/** height of the root node */
	readonly rootHeight: number;

	private constructor(stack: Stack<StackFrame>, rootHeight: number) {
		this.#stack = stack;
		this.rootHeight = rootHeight;
	}

	/**
	 * creates a new walker starting at the leftmost position of `root`
	 *
	 * @param root root MST node
	 * @param options optional bounds and pre-computed root height
	 * @returns a new {@link NodeWalker}
	 * @throws {InvalidMstNodeError} if the root height is indeterminate and `rootHeight` was not provided
	 */
	static create(root: MSTNode, options?: NodeWalkerOptions): NodeWalker {
		const height = options?.rootHeight ?? root.height;
		if (height === null) {
			throw new InvalidMstNodeError(`indeterminate mst root height; provide rootHeight if known`);
		}

		const lpath = options?.lpath ?? NodeWalker.PATH_MIN;
		const rpath = options?.rpath ?? NodeWalker.PATH_MAX;

		const stack = new Stack<StackFrame>();
		stack.push({ node: root, lpath, rpath, idx: 0 });

		return new NodeWalker(stack, height);
	}

	/**
	 * creates a standalone walker rooted at `child`, inheriting the current position's bounds and `height - 1`
	 *
	 * @param child decoded MST node for `this.subtree`
	 * @param trusted skip child structural validation when true
	 * @returns a new {@link NodeWalker} rooted at `child`
	 * @throws {InvalidMstNodeError} if no subtree exists or `child` fails structural validation
	 */
	createSubtreeWalker(child: MSTNode, trusted: boolean = false): NodeWalker {
		if (this.subtree === null) {
			throw new InvalidMstNodeError(`cannot descend; no subtree at current position`);
		}

		if (!trusted) {
			validateChildNode(child, this.height, this.lpath, this.rpath);
		}

		return NodeWalker.create(child, {
			lpath: this.lpath,
			rpath: this.rpath,
			rootHeight: this.height - 1,
		});
	}

	/** current stack frame */
	get frame(): StackFrame {
		const frame = this.#stack.peek();
		if (frame === undefined) {
			throw new InvalidMstNodeError(`walker stack is empty`);
		}

		return frame;
	}

	/** current traversal depth (0 at root) */
	get depth(): number {
		return this.#stack.size - 1;
	}

	/** current height in the tree (decreases by 1 per descent) */
	get height(): number {
		return this.rootHeight - (this.#stack.size - 1);
	}

	/** key/path immediately to the left of the current cursor position */
	get lpath(): string {
		const frame = this.frame;
		return frame.idx === 0 ? frame.lpath : frame.node.keys[frame.idx - 1]!;
	}

	/** value CID immediately to the left of the current cursor position, or null at index 0 */
	get lval(): CidLink | null {
		const frame = this.frame;
		return frame.idx === 0 ? null : frame.node.values[frame.idx - 1]!;
	}

	/** subtree CID at the current cursor position, or null if none */
	get subtree(): CidLink | null {
		const frame = this.frame;
		return frame.node.subtrees[frame.idx] ?? null;
	}

	/** key/path immediately to the right of the current cursor position */
	get rpath(): string {
		const frame = this.frame;
		return frame.idx === frame.node.keys.length ? frame.rpath : frame.node.keys[frame.idx]!;
	}

	/** value CID immediately to the right of the current cursor position, or null past the last key */
	get rval(): CidLink | null {
		const frame = this.frame;
		return frame.idx === frame.node.values.length ? null : frame.node.values[frame.idx]!;
	}

	/** whether the walker is at the right boundary of its root frame (even if a subtree remains) */
	get atEnd(): boolean {
		const bottom = this.#stack.peekBottom();
		return this.#stack.size === 0 || (bottom !== undefined && this.rpath === bottom.rpath);
	}

	/** whether the walker has reached the end of the tree */
	get done(): boolean {
		return this.atEnd && (this.#stack.size === 0 || this.subtree === null);
	}

	/** whether the cursor can advance right within the current node */
	get canGoRight(): boolean {
		const frame = this.frame;
		return frame.idx + 1 < frame.node.subtrees.length;
	}

	/**
	 * advances the cursor right within the current node
	 *
	 * @throws {InvalidMstNodeError} if already at the rightmost position in the current node
	 */
	right(): void {
		if (!this.canGoRight) {
			throw new InvalidMstNodeError(`cursor is already at rightmost position in node`);
		}

		this.frame.idx += 1;
	}

	/**
	 * advances the cursor right, or pops up to the nearest ancestor that can advance right
	 *
	 * @throws {InvalidMstNodeError} if attempting to navigate past the root (check `done` first)
	 */
	rightOrUp(): void {
		const stack = this.#stack;
		while (!this.canGoRight) {
			stack.pop();
			if (stack.size === 0) {
				throw new InvalidMstNodeError(`cannot navigate beyond root; check .done before calling`);
			}
		}

		this.frame.idx += 1;
	}

	/**
	 * descends into `this.subtree` using an already-loaded child node. when `!trusted`, validates that `child`
	 * is non-empty, its height matches `this.height - 1`, and all of its keys fall strictly within
	 * `(this.lpath, this.rpath)`.
	 *
	 * @param child decoded child MST node
	 * @param trusted skip structural validation when true
	 * @throws {InvalidMstNodeError} if no subtree exists, max depth is exceeded, or validation fails
	 */
	down(child: MSTNode, trusted: boolean = false): void {
		if (this.subtree === null) {
			throw new InvalidMstNodeError(`cannot descend; no subtree at current position`);
		}

		const stack = this.#stack;
		if (stack.size > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${stack.size}`);
		}

		if (!trusted) {
			validateChildNode(child, this.height, this.lpath, this.rpath);
		}

		stack.push({
			node: child,
			lpath: this.lpath,
			rpath: this.rpath,
			idx: 0,
		});
	}
}

/**
 * validates a non-root child node against its parent's height and exclusive `(lpath, rpath)` key bounds
 *
 * @param child decoded child MST node
 * @param parentHeight height of the parent node
 * @param lpath exclusive lower key bound from parent
 * @param rpath exclusive upper key bound from parent
 * @throws {InvalidMstNodeError} if the child violates MST structural invariants
 * @internal
 */
export const validateChildNode = (
	child: MSTNode,
	parentHeight: number,
	lpath: string,
	rpath: string,
): void => {
	if (child.isEmpty) {
		throw new InvalidMstNodeError(`non-root mst node cannot be empty`);
	}

	const expectedHeight = parentHeight - 1;
	if (expectedHeight < 0) {
		throw new InvalidMstNodeError(`mst subtree below height 0`);
	}

	const childHeight = child.height;
	if (childHeight !== null && childHeight !== expectedHeight) {
		throw new InvalidMstNodeError(
			`inconsistent mst subtree height; got=${childHeight}; expected=${expectedHeight}`,
		);
	}

	const keys = child.keys;
	if (keys.length > 0) {
		if (keys[0]! <= lpath) {
			throw new InvalidMstNodeError(`mst child key violates lower bound; key=${keys[0]}; lpath=${lpath}`);
		}

		const lastKey = keys[keys.length - 1]!;
		if (lastKey >= rpath) {
			throw new InvalidMstNodeError(`mst child key violates upper bound; key=${lastKey}; rpath=${rpath}`);
		}
	}
};

// #region range bounds

/** options for iterating MST entries over a key range */
export interface MstRangeOptions {
	/** key prefix filter, e.g. `'app.bsky.feed.post/'` */
	prefix?: string;
	/** exclusive lower bound */
	gt?: string;
	/** inclusive lower bound */
	gte?: string;
	/** exclusive upper bound */
	lt?: string;
	/** inclusive upper bound */
	lte?: string;
	/** iterate in descending key order (newest-first for TIDs / `listRecords`) */
	reverse?: boolean;
	/** maximum number of entries to yield */
	limit?: number;
}

/**
 * single bound in a normalized key range
 *
 * @internal
 */
export interface RangeBound {
	value: string;
	inclusive: boolean;
}

/**
 * normalized range interval formed by intersecting `prefix` with `gt`/`gte`/`lt`/`lte`
 *
 * @internal
 */
export interface NormalizedRange {
	lower: RangeBound | null;
	upper: RangeBound | null;
	reverse: boolean;
	limit: number;
}

/**
 * intersects `prefix`, `gt`, `gte`, `lt`, `lte`, and `limit` into a normalized interval, or returns `null` if
 * the resulting range is guaranteed empty
 *
 * @param options range query options
 * @returns normalized range bounds, or null if no keys can match
 * @internal
 */
export const normalizeRange = (options?: MstRangeOptions): NormalizedRange | null => {
	const limit = options?.limit ?? Number.POSITIVE_INFINITY;
	if (limit <= 0) {
		return null;
	}

	let lower: RangeBound | null = null;
	let upper: RangeBound | null = null;

	if (options?.prefix !== undefined && options.prefix.length > 0) {
		lower = { value: options.prefix, inclusive: true };

		const prefixUpper = nextPrefix(options.prefix);
		if (prefixUpper !== null) {
			upper = { value: prefixUpper, inclusive: false };
		}
	}

	if (options?.gte !== undefined) {
		lower = tightenLower(lower, options.gte, true);
	}

	if (options?.gt !== undefined) {
		lower = tightenLower(lower, options.gt, false);
	}

	if (options?.lte !== undefined) {
		upper = tightenUpper(upper, options.lte, true);
	}

	if (options?.lt !== undefined) {
		upper = tightenUpper(upper, options.lt, false);
	}

	if (lower !== null && upper !== null) {
		if (lower.value > upper.value) {
			return null;
		}
		if (lower.value === upper.value && (!lower.inclusive || !upper.inclusive)) {
			return null;
		}
	}

	return {
		lower,
		upper,
		reverse: options?.reverse ?? false,
		limit,
	};
};

/**
 * checks if a key satisfies a normalized range's lower bound
 *
 * @param key key to test
 * @param lower lower bound or null
 * @returns true if `key` is within the lower bound
 * @internal
 */
export const matchesLower = (key: string, lower: RangeBound | null): boolean => {
	if (lower === null) {
		return true;
	}
	return lower.inclusive ? key >= lower.value : key > lower.value;
};

/**
 * checks if a key satisfies a normalized range's upper bound
 *
 * @param key key to test
 * @param upper upper bound or null
 * @returns true if `key` is within the upper bound
 * @internal
 */
export const matchesUpper = (key: string, upper: RangeBound | null): boolean => {
	if (upper === null) {
		return true;
	}
	return upper.inclusive ? key <= upper.value : key < upper.value;
};

const tightenLower = (current: RangeBound | null, value: string, inclusive: boolean): RangeBound => {
	if (current === null || value > current.value) {
		return { value, inclusive };
	}
	if (value === current.value) {
		return { value, inclusive: current.inclusive && inclusive };
	}
	return current;
};

const tightenUpper = (current: RangeBound | null, value: string, inclusive: boolean): RangeBound => {
	if (current === null || value < current.value) {
		return { value, inclusive };
	}
	if (value === current.value) {
		return { value, inclusive: current.inclusive && inclusive };
	}
	return current;
};

const nextPrefix = (prefix: string): string | null => {
	for (let i = prefix.length - 1; i >= 0; i--) {
		const code = prefix.charCodeAt(i);
		if (code < 0xffff) {
			return prefix.slice(0, i) + String.fromCharCode(code + 1);
		}
	}
	return null;
};

// #endregion
