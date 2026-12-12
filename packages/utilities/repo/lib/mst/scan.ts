import type { CidLink } from '@atcute/cid';

import { MAX_MST_DEPTH, PATH_MAX, PATH_MIN } from './key.ts';
import type { MSTNode } from './node.ts';
import {
	type NodePosition,
	childPosition,
	rootPosition,
	validateNodeBounds,
	validateNodeHeight,
} from './position.ts';
import type { MstRangeOptions } from './types.ts';

interface ScanFrame {
	node: MSTNode;
	position: NodePosition;
	/** next slot to visit, where subtree `i` is at `2i` and key `i` is at `2i + 1` */
	slot: number;
	parent: ScanFrame | null;
}

/**
 * range scan over a tree that leaves the I/O to its callers
 *
 * entries are read from {@link next} until it returns null, after which the node in {@link pending} has to be
 * loaded and passed to {@link enter} to continue.
 *
 * @internal
 */
export class RangeScan {
	readonly #range: NormalizedRange;
	readonly #trusted: boolean;

	#remaining: number;
	#top: ScanFrame | null = null;
	#pendingPosition: NodePosition | null = null;

	/** node to load, or null if the scan is over */
	pending: CidLink | null;

	private constructor(root: CidLink, range: NormalizedRange, trusted: boolean) {
		this.#range = range;
		this.#trusted = trusted;
		this.#remaining = range.limit;
		this.pending = root;
	}

	/**
	 * creates a scan starting from a root node
	 *
	 * @param root MST root CID
	 * @param range range options
	 * @param options scan options
	 * @returns new scan, or null if no keys can match
	 */
	static create(
		root: CidLink,
		range: MstRangeOptions | undefined,
		options: {
			/** skip validating node heights */
			trusted: boolean;
		},
	): RangeScan | null {
		const normalized = normalizeRange(range);
		return normalized !== null ? new RangeScan(root, normalized, options.trusted) : null;
	}

	/** whether this is going through the entire tree */
	get isFullScan(): boolean {
		const { lower, upper, limit } = this.#range;
		return lower === null && upper === null && limit === Number.POSITIVE_INFINITY;
	}

	/**
	 * continues the scan into the pending node
	 *
	 * @param node loaded node for {@link pending}
	 * @throws {InvalidMstNodeError} if the node is invalid for its position
	 */
	enter(node: MSTNode): void {
		const { lower, upper, reverse } = this.#range;

		let position = this.#pendingPosition;
		if (position === null) {
			// heights only serve to limit the depth of trusted trees, so don't bother with finding the actual one
			position = this.#trusted
				? { height: MAX_MST_DEPTH, lpath: PATH_MIN, rpath: PATH_MAX }
				: rootPosition(node);
		} else {
			validateNodeBounds(node, position);
			if (!this.#trusted) {
				validateNodeHeight(node, position);
			}
		}

		// skip ahead to the bound that the scan starts from, if it falls within this node
		const keys = node.keys;
		let slot = reverse ? keys.length * 2 : 0;

		const bound = reverse ? upper : lower;
		if (bound !== null && (reverse ? position.rpath > bound.value : position.lpath < bound.value)) {
			const idx = node.lowerBound(bound.value);
			slot = keys[idx] === bound.value ? idx * 2 + 1 : idx * 2;
		}

		this.pending = null;
		this.#top = { node, position, slot, parent: this.#top };
	}

	/**
	 * returns the next entry available without loading another node
	 *
	 * @returns `[key, value]` pair, or null if {@link pending} has to be loaded first or the scan is over
	 */
	next(): [key: string, value: CidLink] | null {
		const { lower, upper, reverse } = this.#range;

		while (this.#top !== null && this.#remaining > 0) {
			const frame: ScanFrame = this.#top;
			const { node, position, slot } = frame;
			const keys = node.keys;
			const idx = slot >> 1;

			if (slot < 0 || slot > keys.length * 2) {
				this.#top = frame.parent;
				continue;
			}

			frame.slot = reverse ? slot - 1 : slot + 1;

			if (slot % 2 === 1) {
				const key = keys[idx]!;

				if (reverse ? !matchesLower(key, lower) : !matchesUpper(key, upper)) {
					break;
				}
				// the starting bound can be exclusive
				if (reverse ? !matchesUpper(key, upper) : !matchesLower(key, lower)) {
					continue;
				}

				this.#remaining--;
				return [key, node.values[idx]!];
			}

			const subtree = node.subtrees[idx]!;
			if (subtree === null) {
				continue;
			}

			const subtreePosition = childPosition(node, position, idx);
			if (
				reverse
					? lower !== null && subtreePosition.rpath <= lower.value
					: upper !== null && subtreePosition.lpath >= upper.value
			) {
				break;
			}

			this.#pendingPosition = subtreePosition;
			this.pending = subtree;
			return null;
		}

		return null;
	}
}

// #region range bounds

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
