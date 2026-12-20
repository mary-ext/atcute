import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyEmbedExternal from '../embed/external.ts';

const _itemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereRecommendations#item'),
	),
	/** @maxLength 2000 */
	feedContext: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 2000)]),
	),
	get view() {
		return /*#__PURE__*/ v.variant([
			AppBskyEmbedExternal.viewArticleSchema,
			AppBskyEmbedExternal.viewArticlePublicationSchema,
			AppBskyEmbedExternal.viewGallerySchema,
		]);
	},
});
const _mainSchema = /*#__PURE__*/ v.query('app.bsky.unspecced.getAtmosphereRecommendations', {
	params: /*#__PURE__*/ v.object({
		/**
		 * Recommendation kind. Each kind has its own recommendation source and feedback destination. Unknown
		 * kinds are rejected.
		 */
		kind: /*#__PURE__*/ v.string<'articles' | 'galleries' | 'publications' | (string & {})>(),
		/** Preferred languages for recommendations. Overrides the Accept-Language header when nonempty. */
		langs: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.languageCodeString())),
		/**
		 * @default 25
		 * @minimum 1
		 * @maximum 100
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 100)]),
			25,
		),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** Service DID of the feed generator that receives interaction feedback for this recommendation batch. */
			feedDid: /*#__PURE__*/ v.didString(),
			/** Feed URI to send interaction feedback for this recommendation batch to. */
			feedUri: /*#__PURE__*/ v.resourceUriString(),
			/** @maxLength 100 */
			get items() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(itemSchema), [
					/*#__PURE__*/ v.arrayLength(0, 100),
				]);
			},
			/** Snowflake for this recommendation, use when submitting recommendation events. */
			recIdStr: /*#__PURE__*/ v.string(),
		}),
	},
});

type item$schematype = typeof _itemSchema;
type main$schematype = typeof _mainSchema;

export interface itemSchema extends item$schematype {}
export interface mainSchema extends main$schematype {}

export const itemSchema = _itemSchema as itemSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface Item extends v.InferInput<typeof itemSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.unspecced.getAtmosphereRecommendations': mainSchema;
	}
}
