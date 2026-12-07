import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as OrgTangledGitDefs from '../../git/defs.ts';

const _commitContentSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCommit#commitContent')),
	get author() {
		return /*#__PURE__*/ v.optional(OrgTangledGitDefs.signatureSchema);
	},
	/** @maxLength 1000000 */
	message: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 1000000)]),
	),
});
const _mainSchema = /*#__PURE__*/ v.procedure('org.tangled.temp.git.mergeCommit', {
	params: null,
	input: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get source() {
				return sourceSchema;
			},
			get style() {
				return /*#__PURE__*/ v.variant(
					[mergeStyleMergeSchema, mergeStyleRebaseSchema, mergeStyleSquashSchema],
					true,
				);
			},
			get target() {
				return targetSchema;
			},
		}),
	},
	output: null,
});
const _mergeStyleMergeSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCommit#mergeStyleMerge'),
	),
	/** Merge commit content. Used when merge commit is created. */
	get commit() {
		return commitContentSchema;
	},
});
const _mergeStyleRebaseSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCommit#mergeStyleRebase'),
	),
});
const _mergeStyleSquashSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCommit#mergeStyleSquash'),
	),
	/** Merge commit content. Used when merge commit is created. */
	get commit() {
		return commitContentSchema;
	},
});
const _sourceSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCommit#source')),
	/** Head commit ID to merge */
	commit: /*#__PURE__*/ v.string(),
	/** DID of source git repository */
	repo: /*#__PURE__*/ v.didString(),
});
const _targetSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('org.tangled.temp.git.mergeCommit#target')),
	/** Target branch to merge into */
	branch: /*#__PURE__*/ v.string(),
	/** Head commit ID of target branch */
	commit: /*#__PURE__*/ v.string(),
	/** DID of target git repository */
	repo: /*#__PURE__*/ v.didString(),
});

type commitContent$schematype = typeof _commitContentSchema;
type main$schematype = typeof _mainSchema;
type mergeStyleMerge$schematype = typeof _mergeStyleMergeSchema;
type mergeStyleRebase$schematype = typeof _mergeStyleRebaseSchema;
type mergeStyleSquash$schematype = typeof _mergeStyleSquashSchema;
type source$schematype = typeof _sourceSchema;
type target$schematype = typeof _targetSchema;

export interface commitContentSchema extends commitContent$schematype {}
export interface mainSchema extends main$schematype {}
export interface mergeStyleMergeSchema extends mergeStyleMerge$schematype {}
export interface mergeStyleRebaseSchema extends mergeStyleRebase$schematype {}
export interface mergeStyleSquashSchema extends mergeStyleSquash$schematype {}
export interface sourceSchema extends source$schematype {}
export interface targetSchema extends target$schematype {}

export const commitContentSchema = _commitContentSchema as commitContentSchema;
export const mainSchema = _mainSchema as mainSchema;
export const mergeStyleMergeSchema = _mergeStyleMergeSchema as mergeStyleMergeSchema;
export const mergeStyleRebaseSchema = _mergeStyleRebaseSchema as mergeStyleRebaseSchema;
export const mergeStyleSquashSchema = _mergeStyleSquashSchema as mergeStyleSquashSchema;
export const sourceSchema = _sourceSchema as sourceSchema;
export const targetSchema = _targetSchema as targetSchema;

export interface CommitContent extends v.InferInput<typeof commitContentSchema> {}
export interface MergeStyleMerge extends v.InferInput<typeof mergeStyleMergeSchema> {}
export interface MergeStyleRebase extends v.InferInput<typeof mergeStyleRebaseSchema> {}
export interface MergeStyleSquash extends v.InferInput<typeof mergeStyleSquashSchema> {}
export interface Source extends v.InferInput<typeof sourceSchema> {}
export interface Target extends v.InferInput<typeof targetSchema> {}

export interface $params {}
export interface $input extends v.InferXRPCBodyInput<mainSchema['input']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCProcedures {
		'org.tangled.temp.git.mergeCommit': mainSchema;
	}
}
