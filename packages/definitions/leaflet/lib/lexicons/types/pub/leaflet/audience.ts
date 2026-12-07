import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

const _followersSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.audience#followers')),
});
const _followsSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.audience#follows')),
});
const _paidSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.audience#paid')),
});
const _publicSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.audience#public')),
});
const _subscribersSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.audience#subscribers')),
});
const _tiersSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.audience#tiers')),
	/**
	 * Paid tier ids that grant access. An empty selection grants no membership access.
	 *
	 * @maxLength 50
	 */
	tierIds: /*#__PURE__*/ v.constrain(
		/*#__PURE__*/ v.array(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 100)]),
		),
		[/*#__PURE__*/ v.arrayLength(0, 50)],
	),
});

type followers$schematype = typeof _followersSchema;
type follows$schematype = typeof _followsSchema;
type paid$schematype = typeof _paidSchema;
type public$schematype = typeof _publicSchema;
type subscribers$schematype = typeof _subscribersSchema;
type tiers$schematype = typeof _tiersSchema;

export interface followersSchema extends followers$schematype {}
export interface followsSchema extends follows$schematype {}
export interface paidSchema extends paid$schematype {}
export interface publicSchema extends public$schematype {}
export interface subscribersSchema extends subscribers$schematype {}
export interface tiersSchema extends tiers$schematype {}

export const followersSchema = _followersSchema as followersSchema;
export const followsSchema = _followsSchema as followsSchema;
export const paidSchema = _paidSchema as paidSchema;
export const publicSchema = _publicSchema as publicSchema;
export const subscribersSchema = _subscribersSchema as subscribersSchema;
export const tiersSchema = _tiersSchema as tiersSchema;

export interface Followers extends v.InferInput<typeof followersSchema> {}
export interface Follows extends v.InferInput<typeof followsSchema> {}
export interface Paid extends v.InferInput<typeof paidSchema> {}
export interface Public extends v.InferInput<typeof publicSchema> {}
export interface Subscribers extends v.InferInput<typeof subscribersSchema> {}
export interface Tiers extends v.InferInput<typeof tiersSchema> {}
