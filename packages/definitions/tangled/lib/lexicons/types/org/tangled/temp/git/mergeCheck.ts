import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _conflictSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCheck#conflict')),
	/** Path of the conflicted file */
	filename: /*#__PURE__*/ v.string(),
	/** Short classification of the conflict */
	reason: /*#__PURE__*/ v.string(),
});
const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.git.mergeCheck', {
	params: /*#__PURE__*/ v.object({
		/**
		 * DIDs of the repositories to read objects from
		 *
		 * @minLength 1
		 * @maxLength 2
		 */
		repos: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString()), [
			/*#__PURE__*/ v.arrayLength(1, 2),
		]),
		/** Source commit to merge (theirs) */
		source: /*#__PURE__*/ v.string(),
		/** Target branch tip to merge into (ours) */
		target: /*#__PURE__*/ v.string(),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get conflicts() {
				return /*#__PURE__*/ v.array(conflictSchema);
			},
			/** Whether the merge has unresolved conflicts */
			isConflicted: /*#__PURE__*/ v.boolean(),
			/** Additional detail, e.g. unrelated histories */
			message: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
		}),
	},
});

type conflict$schematype = typeof _conflictSchema;
type main$schematype = typeof _mainSchema;

export interface conflictSchema extends conflict$schematype {}
export interface mainSchema extends main$schematype {}

export const conflictSchema = _conflictSchema as conflictSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface Conflict extends v.InferInput<typeof conflictSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.temp.git.mergeCheck': mainSchema;
	}
}
