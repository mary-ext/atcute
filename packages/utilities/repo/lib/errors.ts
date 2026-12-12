/** base error for repository operations */
export class RepoError extends Error {
	override name = 'RepoError';
}

/** thrown when an MST key is invalid */
export class InvalidMstKeyError extends RepoError {
	override name = 'InvalidMstKeyError';
	/** invalid key */
	readonly key: string;

	/**
	 * creates an invalid MST key error
	 *
	 * @param key invalid key
	 */
	constructor(key: string) {
		super(`invalid mst key; key=${key}`);
		this.key = key;
	}
}

/** thrown when an MST node or tree structure is invalid */
export class InvalidMstNodeError extends RepoError {
	override name = 'InvalidMstNodeError';
	/** offending node CID, if known */
	readonly cid: string | undefined;

	/**
	 * creates an invalid MST node error
	 *
	 * @param message error description
	 * @param cid offending node CID
	 */
	constructor(message: string, cid?: string) {
		super(cid !== undefined ? `${message}; cid=${cid}` : message);
		this.cid = cid;
	}
}

/** thrown when a referenced block is missing */
export class MissingBlockError extends RepoError {
	override name = 'MissingBlockError';
	/** missing block CID */
	readonly cid: string;
	/** expected block role, if known */
	readonly def: string | undefined;

	/**
	 * creates a missing block error
	 *
	 * @param cid missing block CID
	 * @param def expected block role
	 */
	constructor(cid: string, def?: string) {
		super(def !== undefined ? `missing block; cid=${cid}; type=${def}` : `missing block; cid=${cid}`);
		this.cid = cid;
		this.def = def;
	}
}

/** thrown when a block's bytes do not match its CID */
export class BlockMismatchError extends RepoError {
	override name = 'BlockMismatchError';
	/** expected CID */
	readonly cid: string;
	/** computed CID */
	readonly actual: string;

	/**
	 * creates a block mismatch error
	 *
	 * @param cid expected CID
	 * @param actual computed CID
	 */
	constructor(cid: string, actual: string) {
		super(`block does not match its cid; expected=${cid}; actual=${actual}`);
		this.cid = cid;
		this.actual = actual;
	}
}

/**
 * thrown when a streamed repository or MST diff has a node that's linked more than once, other traversals
 * throw {@link InvalidMstNodeError} instead
 */
export class VisitedCidError extends RepoError {
	override name = 'VisitedCidError';
	/** repeated node CID */
	readonly cid: string;

	/**
	 * creates a visited CID error
	 *
	 * @param cid repeated node CID
	 */
	constructor(cid: string) {
		super(`mst node already visited; cid=${cid}`);
		this.cid = cid;
	}
}

/** thrown when a record or commit proof is invalid */
export class InvalidProofError extends RepoError {
	override name = 'InvalidProofError';
}

/** thrown when commit validation or signature verification fails */
export class CommitVerificationError extends RepoError {
	override name = 'CommitVerificationError';
}

/** thrown when a compare-and-swap check fails */
export class InvalidSwapError extends RepoError {
	override name = 'InvalidSwapError';
	/** MST key, if record-scoped */
	readonly key: string | undefined;
	/** expected CID, or null if absence was expected */
	readonly expected: string | null;
	/** actual CID, or null if absent */
	readonly actual: string | null;

	/**
	 * creates an invalid swap error
	 *
	 * @param expected expected CID, or null
	 * @param actual actual CID, or null
	 * @param key MST key for record-level swaps
	 */
	constructor(expected: string | null, actual: string | null, key?: string) {
		const target = key !== undefined ? `key=${key}; ` : ``;
		super(`swap mismatch; ${target}expected=${expected ?? 'null'}; actual=${actual ?? 'null'}`);
		this.key = key;
		this.expected = expected;
		this.actual = actual;
	}
}
