import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.space.importSpaceMeta', {
	params: null,
	input: {
		type: 'blob',
		encoding: ['application/vnd.dasl.star'],
	},
	output: null,
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params {}
export type $input = v.InferXRPCBodyInput<mainSchema['input']>;

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'com.atproto.space.importSpaceMeta': mainSchema;
	}
}
