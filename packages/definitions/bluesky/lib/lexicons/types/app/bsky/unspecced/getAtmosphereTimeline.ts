import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyActorDefs from '../actor/defs.ts';
import * as AppBskyEmbedExternal from '../embed/external.ts';
import * as AppBskyFeedDefs from '../feed/defs.ts';

const _activityActorGroupSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activityActorGroup'),
	),
	actor: /*#__PURE__*/ v.didString(),
	collection: /*#__PURE__*/ v.nsidString(),
	id: /*#__PURE__*/ v.string(),
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get item() {
		return activityItemSchema;
	},
	/**
	 * All visible group item URIs, including the hydrated item, in newest-first timeline order.
	 *
	 * @minLength 2
	 */
	uris: /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(/*#__PURE__*/ v.resourceUriString()), [
		/*#__PURE__*/ v.arrayLength(2),
	]),
});
const _activityGroupItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activityGroupItem'),
	),
	collection: /*#__PURE__*/ v.nsidString(),
	get record() {
		return activityRecordSchema;
	},
});
const _activityItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activityItem'),
	),
	/**
	 * The Bluesky post associated with the rendered article or livestream, as declared by its author. The
	 * referenced post may not be available.
	 */
	get bskyPostRef() {
		return /*#__PURE__*/ v.optional(ComAtprotoRepoStrongRef.mainSchema);
	},
	collection: /*#__PURE__*/ v.nsidString(),
	get record() {
		return activityRecordSchema;
	},
	/**
	 * Collection-specific activity references targeting this item's record. Article creations with related
	 * activity remain standalone; only the parent item's view is hydrated.
	 */
	get relatedActivity() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(activityRelatedGroupSchema));
	},
	get view() {
		return /*#__PURE__*/ v.optional(
			/*#__PURE__*/ v.variant([
				AppBskyEmbedExternal.viewArticleSchema,
				AppBskyEmbedExternal.viewArticlePublicationSchema,
				AppBskyEmbedExternal.viewGallerySchema,
				AppBskyEmbedExternal.viewLivestreamSchema,
				AppBskyFeedDefs.postViewSchema,
			]),
		);
	},
	/**
	 * The hydrated Bluesky post associated with the rendered article or livestream, as declared by its author.
	 * Omitted when the post is unavailable to the viewer.
	 */
	get viewBskyPost() {
		return /*#__PURE__*/ v.optional(AppBskyFeedDefs.postViewSchema);
	},
	get viewerState() {
		return viewerStateSchema;
	},
});
const _activityRecordSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activityRecord'),
	),
	cid: /*#__PURE__*/ v.cidString(),
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	uri: /*#__PURE__*/ v.resourceUriString(),
});
const _activityRelatedGroupSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activityRelatedGroup'),
	),
	/**
	 * Visible activity references in newest-first timeline order. Every activity has the bucket's collection.
	 *
	 * @minLength 1
	 */
	get activities() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(activityGroupItemSchema), [
			/*#__PURE__*/ v.arrayLength(1),
		]);
	},
	/**
	 * Unique actors in first-appearance order among the bucket's activities.
	 *
	 * @minLength 1
	 */
	get actors() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(AppBskyActorDefs.profileViewBasicSchema), [
			/*#__PURE__*/ v.arrayLength(1),
		]);
	},
	collection: /*#__PURE__*/ v.nsidString(),
});
const _activitySubjectSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activitySubject'),
	),
	/** The author's declared Bluesky post for the target. The post may be unavailable. */
	get bskyPostRef() {
		return /*#__PURE__*/ v.optional(ComAtprotoRepoStrongRef.mainSchema);
	},
	uri: /*#__PURE__*/ v.resourceUriString(),
	get view() {
		return /*#__PURE__*/ v.variant([
			AppBskyEmbedExternal.viewArticleSchema,
			AppBskyEmbedExternal.viewArticlePublicationSchema,
			AppBskyEmbedExternal.viewGallerySchema,
		]);
	},
	/**
	 * The hydrated Bluesky post declared by the target's author. Omitted when the post is unavailable to the
	 * viewer.
	 */
	get viewBskyPost() {
		return /*#__PURE__*/ v.optional(AppBskyFeedDefs.postViewSchema);
	},
	get viewerState() {
		return viewerStateSchema;
	},
});
const _activitySubjectGroupSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#activitySubjectGroup'),
	),
	/**
	 * Visible group items in newest-first timeline order. Every activity has the group's collection.
	 *
	 * @minLength 2
	 */
	get activities() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(activityGroupItemSchema), [
			/*#__PURE__*/ v.arrayLength(2),
		]);
	},
	/**
	 * Unique actors in first-appearance order among group items. At least two distinct actors are required.
	 *
	 * @minLength 2
	 */
	get actors() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(AppBskyActorDefs.profileViewBasicSchema), [
			/*#__PURE__*/ v.arrayLength(2),
		]);
	},
	collection: /*#__PURE__*/ v.nsidString(),
	id: /*#__PURE__*/ v.string(),
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get subject() {
		return activitySubjectSchema;
	},
});
const _mainSchema = /*#__PURE__*/ v.query('app.bsky.unspecced.getAtmosphereTimeline', {
	params: /*#__PURE__*/ v.object({
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			get feed() {
				return /*#__PURE__*/ v.array(
					/*#__PURE__*/ v.variant([activityActorGroupSchema, activityItemSchema, activitySubjectGroupSchema]),
				);
			},
		}),
	},
});
const _viewerStateSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimeline#viewerState'),
	),
	subscribed: /*#__PURE__*/ v.boolean(),
});

type activityActorGroup$schematype = typeof _activityActorGroupSchema;
type activityGroupItem$schematype = typeof _activityGroupItemSchema;
type activityItem$schematype = typeof _activityItemSchema;
type activityRecord$schematype = typeof _activityRecordSchema;
type activityRelatedGroup$schematype = typeof _activityRelatedGroupSchema;
type activitySubject$schematype = typeof _activitySubjectSchema;
type activitySubjectGroup$schematype = typeof _activitySubjectGroupSchema;
type main$schematype = typeof _mainSchema;
type viewerState$schematype = typeof _viewerStateSchema;

export interface activityActorGroupSchema extends activityActorGroup$schematype {}
export interface activityGroupItemSchema extends activityGroupItem$schematype {}
export interface activityItemSchema extends activityItem$schematype {}
export interface activityRecordSchema extends activityRecord$schematype {}
export interface activityRelatedGroupSchema extends activityRelatedGroup$schematype {}
export interface activitySubjectSchema extends activitySubject$schematype {}
export interface activitySubjectGroupSchema extends activitySubjectGroup$schematype {}
export interface mainSchema extends main$schematype {}
export interface viewerStateSchema extends viewerState$schematype {}

export const activityActorGroupSchema = _activityActorGroupSchema as activityActorGroupSchema;
export const activityGroupItemSchema = _activityGroupItemSchema as activityGroupItemSchema;
export const activityItemSchema = _activityItemSchema as activityItemSchema;
export const activityRecordSchema = _activityRecordSchema as activityRecordSchema;
export const activityRelatedGroupSchema = _activityRelatedGroupSchema as activityRelatedGroupSchema;
export const activitySubjectSchema = _activitySubjectSchema as activitySubjectSchema;
export const activitySubjectGroupSchema = _activitySubjectGroupSchema as activitySubjectGroupSchema;
export const mainSchema = _mainSchema as mainSchema;
export const viewerStateSchema = _viewerStateSchema as viewerStateSchema;

export interface ActivityActorGroup extends v.InferInput<typeof activityActorGroupSchema> {}
export interface ActivityGroupItem extends v.InferInput<typeof activityGroupItemSchema> {}
export interface ActivityItem extends v.InferInput<typeof activityItemSchema> {}
export interface ActivityRecord extends v.InferInput<typeof activityRecordSchema> {}
export interface ActivityRelatedGroup extends v.InferInput<typeof activityRelatedGroupSchema> {}
export interface ActivitySubject extends v.InferInput<typeof activitySubjectSchema> {}
export interface ActivitySubjectGroup extends v.InferInput<typeof activitySubjectGroupSchema> {}
export interface ViewerState extends v.InferInput<typeof viewerStateSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.unspecced.getAtmosphereTimeline': mainSchema;
	}
}
