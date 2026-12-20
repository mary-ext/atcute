import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledGitDefs from '../../git/defs.ts';

const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.git.getInterdiff', {
	params: /*#__PURE__*/ v.object({
		newBase: /*#__PURE__*/ v.string(),
		newHead: /*#__PURE__*/ v.string(),
		oldBase: /*#__PURE__*/ v.string(),
		oldHead: /*#__PURE__*/ v.string(),
		/**
		 * DIDs of the repositories to read objects from
		 *
		 * @minLength 1
		 * @maxLength 2
		 */
		repos: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString()), [
			/*#__PURE__*/ v.arrayLength(1, 2),
		]),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get diffs() {
				return /*#__PURE__*/ v.array(OrgTangledGitDefs.fileDiffSchema);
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
		'org.tangled.temp.git.getInterdiff': mainSchema;
	}
}
