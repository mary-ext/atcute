import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.space.notifyRepoUpdate', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** SHA-256 digest of the repo's LtHash state. */
			data: /*#__PURE__*/ v.bytes(),
			repo: /*#__PURE__*/ v.didString(),
			repoRev: /*#__PURE__*/ v.tidString(),
			space: /*#__PURE__*/ v.spaceRefString(),
		}),
	},
	output: null,
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'com.atproto.space.notifyRepoUpdate': mainSchema;
	}
}
