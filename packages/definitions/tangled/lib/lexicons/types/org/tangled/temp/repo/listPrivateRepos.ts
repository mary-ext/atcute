import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledSpaceListSpaces from '../../space/listSpaces.ts';

const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.repo.listPrivateRepos', {
	params: /*#__PURE__*/ v.object({
		/** Pagination cursor from a previous response. */
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/**
		 * @default 500
		 * @minimum 1
		 * @maximum 1000
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 1000)]),
			500,
		),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Cursor for the next page, omitted on the last page. */
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get spaces() {
				return /*#__PURE__*/ v.array(OrgTangledSpaceListSpaces.spaceViewSchema);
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
		'org.tangled.temp.repo.listPrivateRepos': mainSchema;
	}
}
