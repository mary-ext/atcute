import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

const _commitSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.getCommitStats#commit')),
	authoredAt: /*#__PURE__*/ v.datetimeString(),
	oid: /*#__PURE__*/ v.string(),
	/** @maxLength 1000 */
	subject: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 1000)]),
});
const _commitGroupSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.getCommitStats#commitGroup')),
	/** @minimum 0 */
	commits: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/** Most recent of these commits. */
	get recent() {
		return /*#__PURE__*/ v.array(commitSchema);
	},
	/**
	 * Every repo these commits were found in.
	 *
	 * @minLength 1
	 */
	repos: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.didString()), [
		/*#__PURE__*/ v.arrayLength(1),
	]),
});
const _mainSchema = /*#__PURE__*/ v.query('org.tangled.temp.git.getCommitStats', {
	params: /*#__PURE__*/ v.object({
		/** Actor whose commits to count. */
		actor: /*#__PURE__*/ v.didString(),
		/**
		 * @default 7
		 * @minimum 1
		 * @maximum 24
		 */
		months: /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(1, 24)]),
			7,
		),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			/** @maxLength 24 */
			get months() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(monthSchema), [
					/*#__PURE__*/ v.arrayLength(0, 24),
				]);
			},
		}),
	},
});
const _monthSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.getCommitStats#month')),
	/**
	 * Commits attributed to the actor during this month.
	 *
	 * @minimum 0
	 */
	commits: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.integer(), [/*#__PURE__*/ v.integerRange(0)]),
	/**
	 * The month's commits grouped by the set of repos they were found in, busiest first.
	 *
	 * @maxLength 30
	 */
	get groups() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(commitGroupSchema), [
			/*#__PURE__*/ v.arrayLength(0, 30),
		]);
	},
	/** Start of this UTC calendar month. */
	start: /*#__PURE__*/ v.datetimeString(),
});

type commit$schematype = typeof _commitSchema;
type commitGroup$schematype = typeof _commitGroupSchema;
type main$schematype = typeof _mainSchema;
type month$schematype = typeof _monthSchema;

export interface commitSchema extends commit$schematype {}
export interface commitGroupSchema extends commitGroup$schematype {}
export interface mainSchema extends main$schematype {}
export interface monthSchema extends month$schematype {}

export const commitSchema = _commitSchema as commitSchema;
export const commitGroupSchema = _commitGroupSchema as commitGroupSchema;
export const mainSchema = _mainSchema as mainSchema;
export const monthSchema = _monthSchema as monthSchema;

export interface Commit extends v.InferInput<typeof commitSchema> {}
export interface CommitGroup extends v.InferInput<typeof commitGroupSchema> {}
export interface Month extends v.InferInput<typeof monthSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'org.tangled.temp.git.getCommitStats': mainSchema;
	}
}
