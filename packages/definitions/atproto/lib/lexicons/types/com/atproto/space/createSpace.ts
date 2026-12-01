import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoManagedspacePolicy from '../managedspace/policy.ts';
import * as ComAtprotoMemberspacePolicy from '../memberspace/policy.ts';
import * as ComAtprotoPersonalspacePolicy from '../personalspace/policy.ts';

const _mainSchema = /*#__PURE__*/ v.procedure('com.atproto.space.createSpace', {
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
			/** Space key. Generated as a TID if not provided. */
			skey: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.recordKeyString()),
			spaceType: /*#__PURE__*/ v.nsidString(),
		}),
	},
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			space: /*#__PURE__*/ v.spaceRefString(),
		}),
	},
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'com.atproto.space.createSpace': mainSchema;
	}
}
