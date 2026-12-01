import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoManagedspacePolicy from '../managedspace/policy.ts';
import * as ComAtprotoMemberspacePolicy from '../memberspace/policy.ts';
import * as ComAtprotoPersonalspacePolicy from '../personalspace/policy.ts';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.space.updateSpace', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/**
			 * PDSes must support all of the listed policies. Other space hosts may support only some of them, and
			 * any host may support policies beyond those listed.
			 */
			get policy() {
				return /*#__PURE__*/ v.variant([
					ComAtprotoManagedspacePolicy.mainSchema,
					ComAtprotoMemberspacePolicy.mainSchema,
					ComAtprotoPersonalspacePolicy.mainSchema,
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
		'com.atproto.space.updateSpace': mainSchema;
	}
}
