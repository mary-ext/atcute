import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoSpaceDefs from './defs.ts';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.getLatestCommit', {
	params: /*#__PURE__*/ v.object({
		repo: /*#__PURE__*/ v.didString(),
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get commit() {
				return ComAtprotoSpaceDefs.commitSchema;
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
		'com.atproto.space.getLatestCommit': mainSchema;
	}
}
