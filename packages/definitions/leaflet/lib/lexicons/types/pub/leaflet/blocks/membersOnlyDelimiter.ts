import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

import * as PubLeafletAudience from '../audience.ts';

const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('pub.leaflet.blocks.membersOnlyDelimiter')),
	/** Who can read past the delimiter. */
	get audience() {
		return /*#__PURE__*/ v.variant([
			PubLeafletAudience.paidSchema,
			PubLeafletAudience.subscribersSchema,
			PubLeafletAudience.tiersSchema,
		]);
	},
	/** When an early-access gate widens to widerReleaseAudience. Absent when the gate never widens. */
	widerReleaseAt: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.datetimeString()),
	/**
	 * Who can read past the delimiter once widerReleaseAt passes, in addition to the original audience. public
	 * removes the gate entirely.
	 */
	get widerReleaseAudience() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.variant([
				PubLeafletAudience.paidSchema,
				PubLeafletAudience.publicSchema,
				PubLeafletAudience.subscribersSchema,
				PubLeafletAudience.tiersSchema,
			]),
		);
	},
});

type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}

export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}
