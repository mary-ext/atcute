import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.managedspace.policy')),
	/** The `did#serviceId` reference of the managing app. */
	managingApp: /*#__PURE__*/ v.string(),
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
