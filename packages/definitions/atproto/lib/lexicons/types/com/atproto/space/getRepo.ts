import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.getRepo', {
	params: /*#__PURE__*/ v.object({
		repo: /*#__PURE__*/ v.didString(),
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
		type: 'blob',
		encoding: ['application/vnd.dasl.star'],
	},
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params extends v.InferInput<mainSchema['params']> {}
export type $output = v.InferXRPCBodyInput<mainSchema['output']>;

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'com.atproto.space.getRepo': mainSchema;
	}
}
