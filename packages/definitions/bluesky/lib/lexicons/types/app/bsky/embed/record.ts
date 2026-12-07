import * as ComAtprotoLabelDefs from '@atcute/atproto/types/label/defs';
import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyActorDefs from '../actor/defs.ts';
import * as AppBskyFeedDefs from '../feed/defs.ts';
import * as AppBskyGraphDefs from '../graph/defs.ts';
import * as AppBskyLabelerDefs from '../labeler/defs.ts';

import * as AppBskyEmbedExternal from './external.ts';
import * as AppBskyEmbedGallery from './gallery.ts';
import * as AppBskyEmbedImages from './images.ts';
import * as AppBskyEmbedRecordWithMedia from './recordWithMedia.ts';
import * as AppBskyEmbedVideo from './video.ts';

const _mainSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.embed.record')),
	get record() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
});
const _viewSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.embed.record#view')),
	get record() {
		return /*#__PURE__*/ v.variant([
			viewBlockedSchema,
			viewDetachedSchema,
			viewNotFoundSchema,
			viewRecordSchema,
			AppBskyFeedDefs.generatorViewSchema,
			AppBskyGraphDefs.listViewSchema,
			AppBskyGraphDefs.starterPackViewBasicSchema,
			AppBskyLabelerDefs.labelerViewSchema,
		]);
	},
});
const _viewBlockedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.embed.record#viewBlocked')),
	get author() {
		return AppBskyFeedDefs.blockedAuthorSchema;
	},
	blocked: /*#__PURE__*/ v.literal(true),
	uri: /*#__PURE__*/ v.resourceUriString(),
});
const _viewDetachedSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.embed.record#viewDetached')),
	detached: /*#__PURE__*/ v.literal(true),
	uri: /*#__PURE__*/ v.resourceUriString(),
});
const _viewNotFoundSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.embed.record#viewNotFound')),
	notFound: /*#__PURE__*/ v.literal(true),
	uri: /*#__PURE__*/ v.resourceUriString(),
});
const _viewRecordSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.literal('app.bsky.embed.record#viewRecord')),
	get author() {
		return AppBskyActorDefs.profileViewBasicSchema;
	},
	cid: /*#__PURE__*/ v.cidString(),
	/**
	 * Present if the record has been edited. Timestamp when the current version of the record was indexed.
	 * indexedAt is unchanged by edits.
	 */
	editedAt: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.datetimeString()),
	get embeds() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.array(
				/*#__PURE__*/ v.variant([
					AppBskyEmbedExternal.viewSchema,
					AppBskyEmbedGallery.viewSchema,
					AppBskyEmbedImages.viewSchema,
					viewSchema,
					AppBskyEmbedRecordWithMedia.viewSchema,
					AppBskyEmbedVideo.viewSchema,
				]),
			),
		);
	},
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get labels() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(ComAtprotoLabelDefs.labelSchema));
	},
	likeCount: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
	/**
	 * The total number of posts in the contiguous OP thread that this post belongs to. Only present when this
	 * post is part of the OP thread.
	 */
	opThreadPostCount: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
	/**
	 * The 1-indexed position of this post within the contiguous OP thread. Only present when this post is part
	 * of the OP thread.
	 */
	opThreadPostIndex: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
	quoteCount: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
	replyCount: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
	repostCount: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.integer()),
	uri: /*#__PURE__*/ v.resourceUriString(),
	/** The record data itself. */
	value: /*#__PURE__*/ v.unknown(),
});

type main$schematype = typeof _mainSchema;
type view$schematype = typeof _viewSchema;
type viewBlocked$schematype = typeof _viewBlockedSchema;
type viewDetached$schematype = typeof _viewDetachedSchema;
type viewNotFound$schematype = typeof _viewNotFoundSchema;
type viewRecord$schematype = typeof _viewRecordSchema;

export interface mainSchema extends main$schematype {}
export interface viewSchema extends view$schematype {}
export interface viewBlockedSchema extends viewBlocked$schematype {}
export interface viewDetachedSchema extends viewDetached$schematype {}
export interface viewNotFoundSchema extends viewNotFound$schematype {}
export interface viewRecordSchema extends viewRecord$schematype {}

export const mainSchema = _mainSchema as mainSchema;
export const viewSchema = _viewSchema as viewSchema;
export const viewBlockedSchema = _viewBlockedSchema as viewBlockedSchema;
export const viewDetachedSchema = _viewDetachedSchema as viewDetachedSchema;
export const viewNotFoundSchema = _viewNotFoundSchema as viewNotFoundSchema;
export const viewRecordSchema = _viewRecordSchema as viewRecordSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}
export interface View extends v.InferInput<typeof viewSchema> {}
export interface ViewBlocked extends v.InferInput<typeof viewBlockedSchema> {}
export interface ViewDetached extends v.InferInput<typeof viewDetachedSchema> {}
export interface ViewNotFound extends v.InferInput<typeof viewNotFoundSchema> {}
export interface ViewRecord extends v.InferInput<typeof viewRecordSchema> {}
