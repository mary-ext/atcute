import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

import * as PubLeafletAudience from '../audience.ts';

const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.blocks.reply')),
	/** Who may reply. Absent means anyone. Checked when a reply is submitted. */
	get audience() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.variant([
				PubLeafletAudience.followersSchema,
				PubLeafletAudience.followsSchema,
				PubLeafletAudience.paidSchema,
				PubLeafletAudience.subscribersSchema,
				PubLeafletAudience.tiersSchema,
			]),
		);
	},
	/**
	 * Label for the button readers use to submit a reply.
	 *
	 * @maxLength 500
	 * @maxGraphemes 50
	 */
	buttonText: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [
			/*#__PURE__*/ v.stringLength(0, 500),
			/*#__PURE__*/ v.stringGraphemes(0, 50),
		]),
	),
	/** When the block stops taking replies. Absent means it never closes. Checked when a reply is submitted. */
	closesAt: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.datetimeString()),
	/**
	 * Tells this block apart from the document's other blocks of its type; interaction records name it in their
	 * `block` field. Records without a matching key belong to the first block of the type.
	 *
	 * @maxLength 100
	 */
	key: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 100)]),
	),
	/**
	 * Text inviting readers to reply, shown beside the button.
	 *
	 * @maxLength 3000
	 * @maxGraphemes 300
	 */
	promptText: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [
			/*#__PURE__*/ v.stringLength(0, 3000),
			/*#__PURE__*/ v.stringGraphemes(0, 300),
		]),
	),
	/** Render each reply in its own publication's theme. Defaults to true. */
	showPublicationTheme: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.boolean()),
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}
