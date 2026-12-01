import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoMemberspaceDefs from './defs.ts';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.memberspace.putMembers', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** @maxLength 100 */
			get members() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(ComAtprotoMemberspaceDefs.memberSchema), [
					/*#__PURE__*/ v.arrayLength(0, 100),
				]);
			},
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
		'com.atproto.memberspace.putMembers': mainSchema;
	}
}
