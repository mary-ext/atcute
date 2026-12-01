import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.listRecords', {
	params: /*#__PURE__*/ v.object({
		/** If omitted, lists records across all collections. */
		collection: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.nsidString()),
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/** @default false */
		excludeValues: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
		/**
		 * @default 50
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			50,
		),
		repo: /*#__PURE__*/ v.didString(),
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get records() {
				return /*#__PURE__*/ v.array(recordSchema);
			},
		}),
	},
});
const _recordSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.listRecords#record')),
	cid: /*#__PURE__*/ v.cidString(),
	collection: /*#__PURE__*/ v.nsidString(),
	rkey: /*#__PURE__*/ v.recordKeyString(),
	value: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.unknown()),
});

type main$schematype = typeof _mainSchema;
type record$schematype = typeof _recordSchema;

export interface mainSchema extends main$schematype {}
export interface recordSchema extends record$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const recordSchema = _recordSchema as recordSchema;

export interface Record extends v.InferInput<typeof recordSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'com.atproto.space.listRecords': mainSchema;
	}
}
