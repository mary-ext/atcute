import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('org.tangled.space.listRepoOps', {
	params: /*#__PURE__*/ v.object({
		/** Pagination cursor from a previous response. Overrides `since` when both are given. */
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/**
		 * Maximum number of operations to return.
		 *
		 * @default 100
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			100,
		),
		/** Return operations after this revision. Use `cursor` for pagination. */
		since: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
		/** Private repo DID. */
		space: /*#__PURE__*/ v.didString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Cursor for the next page, omitted on the last page. */
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get ops() {
				return /*#__PURE__*/ v.array(opEntrySchema);
			},
		}),
	},
});
const _opEntrySchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.space.listRepoOps#opEntry')),
	action: /*#__PURE__*/ v.string<'create' | 'delete' | 'update' | (string & {})>(),
	/** Record CID after the operation. */
	cid: /*#__PURE__*/ v.nullable(/*#__PURE__*/ v.cidString()),
	collection: /*#__PURE__*/ v.nsidString(),
	/** Record CID before the operation. */
	prev: /*#__PURE__*/ v.nullable(/*#__PURE__*/ v.cidString()),
	rev: /*#__PURE__*/ v.tidString(),
	rkey: /*#__PURE__*/ v.recordKeyString(),
});

type main$schematype = typeof _mainSchema;
type opEntry$schematype = typeof _opEntrySchema;

export interface mainSchema extends main$schematype {}
export interface opEntrySchema extends opEntry$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const opEntrySchema = _opEntrySchema as opEntrySchema;

export interface OpEntry extends v.InferInput<typeof opEntrySchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.space.listRepoOps': mainSchema;
	}
}
