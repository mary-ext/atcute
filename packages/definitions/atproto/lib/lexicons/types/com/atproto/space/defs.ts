import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

const _commitSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.defs#commit')),
	/** SHA-256 digest of the repo's LtHash state. */
	data: /*#__PURE__*/ v.bytes(),
	repo: /*#__PURE__*/ v.didString(),
	rev: /*#__PURE__*/ v.tidString(),
	space: /*#__PURE__*/ v.spaceRefString(),
	/** Commit format version, currently 1. */
	ver: /*#__PURE__*/ v.integer(),
});
const _repoRemovedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.defs#repoRemoved')),
	/**
	 * The space revision before this update, if any. Set in notifySpaceUpdate, where a gap indicates missed
	 * notifications, which can be recovered with listWriters.
	 */
	prevSpaceRev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
	repo: /*#__PURE__*/ v.didString(),
	/** The space revision at which this update was sequenced. */
	spaceRev: /*#__PURE__*/ v.tidString(),
});
const _repoWriteSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('com.atproto.space.defs#repoWrite')),
	/** SHA-256 digest of the repo's LtHash state. */
	data: /*#__PURE__*/ v.bytes(),
	/**
	 * The space revision before this update, if any. Set in notifySpaceUpdate, where a gap indicates missed
	 * notifications, which can be recovered with listWriters.
	 */
	prevSpaceRev: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.tidString()),
	repo: /*#__PURE__*/ v.didString(),
	repoRev: /*#__PURE__*/ v.tidString(),
	/** The space revision at which this update was sequenced. */
	spaceRev: /*#__PURE__*/ v.tidString(),
});

type commit$schematype = typeof _commitSchema;
type repoRemoved$schematype = typeof _repoRemovedSchema;
type repoWrite$schematype = typeof _repoWriteSchema;

export interface commitSchema extends commit$schematype {}
export interface repoRemovedSchema extends repoRemoved$schematype {}
export interface repoWriteSchema extends repoWrite$schematype {}

export const commitSchema = _commitSchema as commitSchema;
export const repoRemovedSchema = _repoRemovedSchema as repoRemovedSchema;
export const repoWriteSchema = _repoWriteSchema as repoWriteSchema;

export interface Commit extends v.InferInput<typeof commitSchema> {}
export interface RepoRemoved extends v.InferInput<typeof repoRemovedSchema> {}
export interface RepoWrite extends v.InferInput<typeof repoWriteSchema> {}
