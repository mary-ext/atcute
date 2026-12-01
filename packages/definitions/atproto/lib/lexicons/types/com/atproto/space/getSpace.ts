import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoManagedspacePolicy from '../managedspace/policy.ts';
import * as ComAtprotoMemberspacePolicy from '../memberspace/policy.ts';
import * as ComAtprotoPersonalspacePolicy from '../personalspace/policy.ts';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.getSpace', {
	params: /*#__PURE__*/ v.object({
		space: /*#__PURE__*/ v.spaceRefString(),
	}),
	output: {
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
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'com.atproto.space.getSpace': mainSchema;
	}
}
