import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledMarkupEmbedImage from './embed/image.ts';
import * as OrgTangledMarkupEmbedVideo from './embed/video.ts';

const _inlineSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.markup.markdown#inline')),
	/**
	 * Final post-processed markdown content that will be rendered
	 *
	 * @maxLength 1024
	 * @maxGraphemes 256
	 */
	text: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [
		/*#__PURE__*/ v.stringLength(0, 1024),
		/*#__PURE__*/ v.stringGraphemes(0, 256),
	]),
});
const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.markup.markdown')),
	/** list of blobs referenced in markdown */
	get blobs() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.array(
				/*#__PURE__*/ v.variant([
					OrgTangledMarkupEmbedImage.mainSchema,
					OrgTangledMarkupEmbedVideo.mainSchema,
				]),
			),
		);
	},
	/**
	 * Mentions in the markdown text, resolved when the text was written. An `\@label` or `#label` in the text
	 * is a mention only if an entry here has that label.
	 *
	 * @maxLength 256
	 */
	get mentions() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(
				/*#__PURE__*/ v.array(/*#__PURE__*/ v.variant([mentionRecordSchema, mentionUserSchema])),
				[/*#__PURE__*/ v.arrayLength(0, 256)],
			),
		);
	},
	/**
	 * Final post-processed markdown content that will be rendered
	 *
	 * @maxLength 262144
	 * @maxGraphemes 65536
	 */
	text: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [
		/*#__PURE__*/ v.stringLength(0, 262144),
		/*#__PURE__*/ v.stringGraphemes(0, 65536),
	]),
});
const _mentionRecordSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.markup.markdown#mentionRecord')),
	/**
	 * The label as written in the text, without the leading `#`. For example `4626` or `issue/4626`.
	 *
	 * @maxLength 512
	 */
	label: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 512)]),
	/** The record the label resolved to when the text was written. */
	get record() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
});
const _mentionUserSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.markup.markdown#mentionUser')),
	/** The account the handle resolved to when the text was written. */
	did: /*#__PURE__*/ v.didString(),
	/** The handle as written in the text, without the leading `\@`. */
	handle: /*#__PURE__*/ v.handleString(),
});

type inline$schematype = typeof _inlineSchema;
type main$schematype = typeof _mainSchema;
type mentionRecord$schematype = typeof _mentionRecordSchema;
type mentionUser$schematype = typeof _mentionUserSchema;

export interface inlineSchema extends inline$schematype {}
export interface mainSchema extends main$schematype {}
export interface mentionRecordSchema extends mentionRecord$schematype {}
export interface mentionUserSchema extends mentionUser$schematype {}

export const inlineSchema = _inlineSchema as inlineSchema;
export const mainSchema = _mainSchema as mainSchema;
export const mentionRecordSchema = _mentionRecordSchema as mentionRecordSchema;
export const mentionUserSchema = _mentionUserSchema as mentionUserSchema;

export interface Inline extends v.InferInput<typeof inlineSchema> {}
export interface Main extends v.InferInput<typeof mainSchema> {}
export interface MentionRecord extends v.InferInput<typeof mentionRecordSchema> {}
export interface MentionUser extends v.InferInput<typeof mentionUserSchema> {}
