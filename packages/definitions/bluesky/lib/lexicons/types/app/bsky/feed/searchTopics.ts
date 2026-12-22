import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('app.bsky.feed.searchTopics', {
	params: /*#__PURE__*/ v.object({
		/**
		 * @default 10
		 * @minimum 1
		 * @maximum 100
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 100)]),
			10,
		),
		/**
		 * Search query prefix. If omitted, returns active topics.
		 *
		 * @maxLength 1000
		 * @maxGraphemes 100
		 */
		q: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [
				/*#__PURE__*/ v.stringLength(0, 1000),
				/*#__PURE__*/ v.stringGraphemes(0, 100),
			]),
		),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get topics() {
				return /*#__PURE__*/ v.array(topicViewSchema);
			},
		}),
	},
});
const _topicViewSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.feed.searchTopics#topicView')),
	/**
	 * The total number of indexed posts that declared this topic.
	 *
	 * @minimum 0
	 */
	postCount: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/**
	 * The number of posts that declared this topic within the recent count window.
	 *
	 * @minimum 0
	 */
	postCountWindow: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/**
	 * The display value of the topic.
	 *
	 * @minLength 1
	 * @maxLength 1000
	 * @maxGraphemes 100
	 */
	value: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [
		/*#__PURE__*/ v.stringLength(1, 1000),
		/*#__PURE__*/ v.stringGraphemes(0, 100),
	]),
});

type main$schematype = typeof _mainSchema;
type topicView$schematype = typeof _topicViewSchema;

export interface mainSchema extends main$schematype {}
export interface topicViewSchema extends topicView$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const topicViewSchema = _topicViewSchema as topicViewSchema;

export interface TopicView extends v.InferInput<typeof topicViewSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.feed.searchTopics': mainSchema;
	}
}
