import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query(
	'app.bsky.unspecced.getAtmosphereExplorePublicationRecommendations',
	{
		params: /*#__PURE__*/ v.object({
			/**
			 * @default 25
			 * @minimum 1
			 * @maximum 100
			 */
			limit: /*#__PURE__*/ v.optional(
				/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 100)]),
				25,
			),
			/** DID of the account making the request. Omitted for unauthenticated requests. */
			viewer: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.didString()),
		}),
		output: {
			type: 'lex',
			schema: /*#__PURE__*/ v.object({
				/** @maxLength 100 */
				get publications() {
					return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(publicationSchema), [
						/*#__PURE__*/ v.arrayLength(0, 100),
					]);
				},
				/** Snowflake for this recommendation, use when submitting recommendation events. */
				recIdStr: /*#__PURE__*/ v.string(),
			}),
		},
	},
);
const _publicationSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExplorePublicationRecommendations#publication'),
	),
	/** @maxLength 2000 */
	feedContext: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 2000)]),
	),
	uri: /*#__PURE__*/ v.resourceUriString(),
});

type main$schematype = typeof _mainSchema;
type publication$schematype = typeof _publicationSchema;

export interface mainSchema extends main$schematype {}
export interface publicationSchema extends publication$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const publicationSchema = _publicationSchema as publicationSchema;

export interface Publication extends v.InferInput<typeof publicationSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.unspecced.getAtmosphereExplorePublicationRecommendations': mainSchema;
	}
}
