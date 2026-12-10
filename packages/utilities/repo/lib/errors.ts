/** base error class for AT Protocol repository operations */
export class RepoError extends Error {
	override name = 'RepoError';
}

/** thrown when an MST key is invalid or malformed */
export class InvalidMstKeyError extends RepoError {
	override name = 'InvalidMstKeyError';
	/** the invalid key */
	readonly key: string;

	/**
	 * creates a new invalid MST key error
	 *
	 * @param key the invalid key
	 */
	constructor(key: string) {
		super(`invalid mst key; key=${key}`);
		this.key = key;
	}
}

/** thrown when an MST node or tree structure violates protocol invariants */
export class InvalidMstNodeError extends RepoError {
	override name = 'InvalidMstNodeError';
	/** CID of the offending node, if known */
	readonly cid: string | undefined;

	/**
	 * creates a new invalid MST node error
	 *
	 * @param message description of the structural violation
	 * @param cid optional CID of the offending node
	 */
	constructor(message: string, cid?: string) {
		super(cid !== undefined ? `${message}; cid=${cid}` : message);
		this.cid = cid;
	}
}

/** thrown when a referenced block cannot be found in storage or a CAR archive */
export class MissingBlockError extends RepoError {
	override name = 'MissingBlockError';
	/** CID of the missing block */
	readonly cid: string;
	/** expected block role, if known */
	readonly def: string | undefined;

	/**
	 * creates a new missing block error
	 *
	 * @param cid CID of the missing block
	 * @param def optional expected block role (e.g. `'commit'`, `'mst-node'`, `'record'`)
	 */
	constructor(cid: string, def?: string) {
		super(def !== undefined ? `missing block; cid=${cid}; type=${def}` : `missing block; cid=${cid}`);
		this.cid = cid;
		this.def = def;
	}
}

/** thrown when a block's bytes do not hash to its expected CID */
export class BlockMismatchError extends RepoError {
	override name = 'BlockMismatchError';
	/** expected CID */
	readonly cid: string;
	/** CID computed from the block's bytes */
	readonly actual: string;

	/**
	 * creates a new block mismatch error
	 *
	 * @param cid expected CID
	 * @param actual CID computed from the block's bytes
	 */
	constructor(cid: string, actual: string) {
		super(`block does not match its cid; expected=${cid}; actual=${actual}`);
		this.cid = cid;
		this.actual = actual;
	}
}

/** thrown when an MST traversal visits the same node CID more than once (cycle or shared subtree) */
export class VisitedCidError extends RepoError {
	override name = 'VisitedCidError';
	/** CID of the repeated node */
	readonly cid: string;

	/**
	 * creates a new visited CID error
	 *
	 * @param cid CID of the repeated node
	 */
	constructor(cid: string) {
		super(`mst node already visited; cid=${cid}`);
		this.cid = cid;
	}
}

/** thrown when a record or commit inclusion/exclusion proof is invalid */
export class InvalidProofError extends RepoError {
	override name = 'InvalidProofError';
}

/** thrown when commit structure, metadata, or signature verification fails */
export class CommitVerificationError extends RepoError {
	override name = 'CommitVerificationError';
}

/** thrown when a compare-and-swap precondition fails during write staging */
export class InvalidSwapError extends RepoError {
	override name = 'InvalidSwapError';
	/** repo path whose swap check failed, if record-scoped */
	readonly key: string | undefined;
	/** expected CID, or null if absence was expected */
	readonly expected: string | null;
	/** actual CID found, or null if absent */
	readonly actual: string | null;

	/**
	 * creates a new invalid swap error
	 *
	 * @param expected expected CID, or null
	 * @param actual actual CID found, or null
	 * @param key optional repo path for record-level swaps
	 */
	constructor(expected: string | null, actual: string | null, key?: string) {
		const target = key !== undefined ? `key=${key}; ` : ``;
		super(`swap mismatch; ${target}expected=${expected ?? 'null'}; actual=${actual ?? 'null'}`);
		this.key = key;
		this.expected = expected;
		this.actual = actual;
	}
}
