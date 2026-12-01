import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _mainSchema = /*#__PURE__*/ v.query('com.atproto.space.listSpaces', {
	params: /*#__PURE__*/ v.object({
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		/**
		 * @default 50
		 * @minimum 1
		 * @maximum 100
		 */
		limit: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 100)]),
			50,
		),
		/** Filter to spaces with this DID as their authority. */
		spaceDid: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.didString()),
		spaceType: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.nsidString()),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get spaces() {
				return /*#__PURE__*/ v.array(spaceViewSchema);
			},
		}),
	},
});
const _spaceViewSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.listSpaces#spaceView')),
	/** The current commit data of the account's repo in the space, if it has one. */
	data: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.bytes()),
	/** The current revision of the account's repo in the space, if it has one. */
	repoRev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
	space: /*#__PURE__*/ v.spaceRefString(),
	/** The current revision of the space. Only included if the account is the space's authority. */
	spaceRev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
});

type main$schematype = typeof _mainSchema;
type spaceView$schematype = typeof _spaceViewSchema;

export interface mainSchema extends main$schematype {}
export interface spaceViewSchema extends spaceView$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const spaceViewSchema = _spaceViewSchema as spaceViewSchema;

export interface SpaceView extends v.InferInput<typeof spaceViewSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'com.atproto.space.listSpaces': mainSchema;
	}
}
