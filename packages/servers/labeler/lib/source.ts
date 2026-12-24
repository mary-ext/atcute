type Awaitable<T> = T | PromiseLike<T>;

/** label contents. falsy optional fields are treated as omitted */
export interface LabelFields {
	/** AT-URI or DID of the subject */
	uri: string;
	/** version of the subject this applies to */
	cid?: string | null;
	/** label value */
	val: string;
	/** whether this negates an earlier label with the same `uri`, `cid`, and `val` */
	neg?: boolean | number | null;
	/** creation timestamp */
	cts: string;
	/** expiration timestamp */
	exp?: string | null;
}

/** stored label */
export interface LabelRow extends LabelFields {
	/** sequence number, starting from 1. gaps are allowed */
	seq: number;
	/** signature bytes, the label is signed on read if omitted */
	sig?: Uint8Array | null;
}

/** parsed `uriPatterns`, a label only has to match one of them */
export interface UriPatterns {
	/** full URIs */
	exact: string[];
	/** URI prefixes, without the trailing `*` */
	prefixes: string[];
}

/** options for listing labels */
export interface ListLabelsOptions {
	/** exclusive lower bound for `seq` */
	after: number;
	/** number of labels to return, fewer means that there are no more */
	limit: number;
	/** subjects to filter by, omitted if any subject matches */
	uris?: UriPatterns;
}

/** read access to stored labels */
export interface LabelSource {
	/**
	 * gets the latest sequence number. must not go down if labels are deleted, subscribers ahead of it are
	 * rejected.
	 *
	 * @returns highest sequence number ever used, or 0 if there are none
	 */
	getLatestSeq(): Awaitable<number>;
	/**
	 * lists labels in ascending `seq` order, including negations. labels must become visible in that order too,
	 * subscribers miss the late ones.
	 *
	 * @param options list options
	 * @returns matching labels
	 */
	list(options: ListLabelsOptions): Awaitable<LabelRow[]>;
}
