import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

const _memberSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.memberspace.defs#member')),
	did: /*#__PURE__*/ v.didString(),
	read: /*#__PURE__*/ v.boolean(),
	write: /*#__PURE__*/ v.boolean(),
});

type member$schematype = typeof _memberSchema;

export interface memberSchema extends member$schematype {}

export const memberSchema = _memberSchema as memberSchema;

export interface Member extends v.InferInput<typeof memberSchema> {}
