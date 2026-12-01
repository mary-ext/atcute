import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.memberspace.policy')),
	/** If set, only these apps (by OAuth client ID) may read the space. */
	allowedApps: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.genericUriString())),
	/**
	 * If true, anyone may read the space. Otherwise, only members with read access.
	 *
	 * @default false
	 */
	publicRead: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
	/**
	 * If true, any account's writes are tracked in the writer set, except members without write access.
	 * Otherwise, only members with write access.
	 *
	 * @default false
	 */
	publicWrite: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
	/**
	 * Publish the member list as com.atproto.memberspace.member records in the space.
	 *
	 * @default false
	 */
	publishMembers: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
	/**
	 * Publish the policy as a com.atproto.space.policy record in the space.
	 *
	 * @default false
	 */
	publishPolicy: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean(), false),
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}
