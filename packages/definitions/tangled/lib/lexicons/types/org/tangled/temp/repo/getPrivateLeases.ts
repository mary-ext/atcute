import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _leaseSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.repo.getPrivateLeases#lease')),
	/**
	 * Whole seconds left on the lease, counted from when the caller sent this request.
	 *
	 * @minimum 0
	 */
	leaseSeconds: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	),
	/** Replay the roster through at least this revision before serving. */
	rev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
	/**
	 * `live` holds for `leaseSeconds`. `lapsed` means there is no lease. `unknown` means serve nothing and
	 * delete nothing.
	 */
	state: /*#__PURE__*/ v.string<'lapsed' | 'live' | 'unknown' | (string & {})>(),
	uri: /*#__PURE__*/ v.didString(),
	/**
	 * Knot lease version for this private repo. Zero when the state is `unknown`, but zero alone doesn't mean
	 * unknown.
	 *
	 * @minimum 0
	 */
	version: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
});
const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.repo.getPrivateLeases', {
	params: /*#__PURE__*/ v.object({
		/**
		 * Require an answer the mirror got from the knot after this request started. Use it after a restart or a
		 * gap in notices.
		 *
		 * @default false
		 */
		fresh: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
		knot: /*#__PURE__*/ v.didString(),
		/**
		 * Private repo DID, repeated for each, without duplicates.
		 *
		 * @minLength 1
		 * @maxLength 100
		 */
		spaces: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString()), [
			/*#__PURE__*/ v.arrayLength(1, 100),
		]),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Knot the mirror asked. */
			origin: /*#__PURE__*/ v.genericUriString(),
			get spaces() {
				return /*#__PURE__*/ v.array(leaseSchema);
			},
		}),
	},
});

type lease$schematype = typeof _leaseSchema;
type main$schematype = typeof _mainSchema;

export interface leaseSchema extends lease$schematype {}
export interface mainSchema extends main$schematype {}

export const leaseSchema = _leaseSchema as leaseSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface Lease extends v.InferInput<typeof leaseSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.temp.repo.getPrivateLeases': mainSchema;
	}
}
