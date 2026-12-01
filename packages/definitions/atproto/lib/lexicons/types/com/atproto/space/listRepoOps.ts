import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoSpaceDefs from './defs.ts';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.listRepoOps', {
	params: /*#__PURE__*/ v.object({
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/** @default false */
		excludeValues: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
		/**
		 * @default 100
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			100,
		),
		repo: /*#__PURE__*/ v.didString(),
		since: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * The repo's current commit. A syncer compares it against its own set hash once it has applied the last
			 * page, which has no cursor.
			 */
			get commit() {
				return ComAtprotoSpaceDefs.commitSchema;
			},
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get ops() {
				return /*#__PURE__*/ v.array(opEntrySchema);
			},
		}),
	},
});
const _opEntrySchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.listRepoOps#opEntry')),
	/** CID of the record after the operation. Null for deletes. */
	cid: /*#__PURE__*/ v.nullable(/*#__PURE__*/ v.cidString()),
	collection: /*#__PURE__*/ v.nsidString(),
	/** CID of the record before the operation. Null for creates. */
	prev: /*#__PURE__*/ v.nullable(/*#__PURE__*/ v.cidString()),
	rev: /*#__PURE__*/ v.tidString(),
	rkey: /*#__PURE__*/ v.recordKeyString(),
	/** Omitted for deletes, if excludeValues is set, or if the record has since changed. */
	value: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.unknown()),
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
		'com.atproto.space.listRepoOps': mainSchema;
	}
}
