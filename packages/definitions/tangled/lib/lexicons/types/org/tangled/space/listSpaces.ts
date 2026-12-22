import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('org.tangled.space.listSpaces', {
	params: /*#__PURE__*/ v.object({
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/**
		 * Maximum number of private repos to return.
		 *
		 * @default 50
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			50,
		),
		/**
		 * Up to 100 private repo DIDs to check in one response, repeating the parameter for each. Don't combine
		 * it with limit or cursor. A requested private repo left out of the response isn't in the caller's
		 * listing as of the response version.
		 *
		 * @maxLength 100
		 */
		spaces: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString()), [
				/*#__PURE__*/ v.arrayLength(0, 100),
			]),
		),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get spaces() {
				return /*#__PURE__*/ v.array(spaceViewSchema);
			},
			/**
			 * Knot-wide lease version when this page was read, so a private repo missing from it is missing as of
			 * this version. Only indexers listed on a private repo on this knot get it. Across several pages, use
			 * the lowest version.
			 *
			 * @minimum 0
			 */
			version: /*#__PURE__*/ v.optional(
				/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
			),
		}),
	},
});
const _spaceViewSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.space.listSpaces#spaceView')),
	/** When the indexer's lease ends unless refreshed. Omitted for users. */
	expiresAt: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.datetimeString()),
	/**
	 * Whole seconds left on the lease when the knot builds the response, rounded down. Omitted for users.
	 *
	 * @minimum 0
	 */
	leaseSeconds: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	),
	/**
	 * Current revision of the private repo, in the same format as listRepoOps and notifyWrite. Omitted if it
	 * has no commits.
	 */
	rev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
	/** Private repo DID. */
	uri: /*#__PURE__*/ v.didString(),
});

type main$schematype = typeof _mainSchema;
type spaceView$schematype = typeof _spaceViewSchema;

export interface mainSchema extends main$schematype {}
export interface spaceViewSchema extends spaceView$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const spaceViewSchema = _spaceViewSchema as spaceViewSchema;

export interface SpaceView extends v.InferInput<typeof spaceViewSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.space.listSpaces': mainSchema;
	}
}
