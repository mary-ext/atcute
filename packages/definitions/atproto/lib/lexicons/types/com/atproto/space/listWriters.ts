import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoSpaceDefs from './defs.ts';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.listWriters', {
	params: /*#__PURE__*/ v.object({
		/**
		 * Return repos updated after this space revision. Removed repos may be garbage collected after 72 hrs, so
		 * a syncer whose last seen space revision is older should list the whole writer set instead.
		 */
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/**
		 * @default 100
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			100,
		),
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			/** The latest update to each repo, ordered by spaceRev, ascending. prevSpaceRev is not set. */
			get repos() {
				return /*#__PURE__*/ v.array(
					/*#__PURE__*/ v.variant([
						ComAtprotoSpaceDefs.repoRemovedSchema,
						ComAtprotoSpaceDefs.repoWriteSchema,
					]),
				);
			},
		}),
	},
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'com.atproto.space.listWriters': mainSchema;
	}
}
