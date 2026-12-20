/** criteria for finding a key in a keyset */
export interface KeySearchOptions {
	/** find by specific key ID */
	kid?: string;
	/** find by algorithm (single or array of acceptable algs) */
	alg?: string | readonly string[];
	/** include keys marked as `revoked` (defaults to false) */
	allowRevoked?: boolean;
	/** leeway in seconds when checking `nbf` and `exp` (defaults to 0). pass `Infinity` to skip both checks. */
	clockTolerance?: number;
	/** reference date for `nbf` and `exp` checks (defaults to current time) */
	currentDate?: Date;
}
