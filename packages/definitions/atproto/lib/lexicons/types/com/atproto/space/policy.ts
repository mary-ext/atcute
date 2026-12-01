import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as ComAtprotoManagedspacePolicy from '../managedspace/policy.ts';
import * as ComAtprotoMemberspacePolicy from '../memberspace/policy.ts';
import * as ComAtprotoPersonalspacePolicy from '../personalspace/policy.ts';

const _mainSchema = /*#__PURE__*/ v.record(
	/*#__PURE__*/ v.literal('self'),
	/*#__PURE__*/ v.object({
		$type: /*#__PURE__*/ v.literal('com.atproto.space.policy'),
		/**
		 * PDSes must support all of the listed policies. Other space hosts may support only some of them, and any
		 * host may support policies beyond those listed.
		 */
		get policy() {
			return /*#__PURE__*/ v.variant([
				ComAtprotoManagedspacePolicy.mainSchema,
				ComAtprotoMemberspacePolicy.mainSchema,
				ComAtprotoPersonalspacePolicy.mainSchema,
			]);
		},
	}),
);

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}

declare module '@atcute/lexicons/ambient' {
	interface Records {
		'com.atproto.space.policy': mainSchema;
	}
}
