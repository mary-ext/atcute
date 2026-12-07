import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyActorDefs from '../actor/defs.ts';
import * as AppBskyEmbedExternal from '../embed/external.ts';
import * as AppBskyFeedDefs from '../feed/defs.ts';

const _activityActorGroupSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activityActorGroup'),
	),
	/**
	 * All activities in the group, newest first.
	 *
	 * @minLength 2
	 */
	get activities() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(activityActorGroupItemSchema), [
			/*#__PURE__*/ v.arrayLength(2),
		]);
	},
	actor: /*#__PURE__*/ v.didString(),
	collection: /*#__PURE__*/ v.nsidString(),
	/** When the group's newest activity was indexed. */
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	/**
	 * Hydrated subjects of the group's activities, newest first. Currently only the newest subject is included;
	 * clients can hydrate the rest from the subject URIs in activities.
	 *
	 * @minLength 1
	 */
	get subjects() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(activitySubjectSchema), [
			/*#__PURE__*/ v.arrayLength(1),
		]);
	},
});
const _activityActorGroupItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activityActorGroupItem'),
	),
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get ref() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
	/** The content the activity targets. Matches ref.uri for activities that create content. */
	subject: /*#__PURE__*/ v.resourceUriString(),
});
const _activityItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activityItem'),
	),
	actor: /*#__PURE__*/ v.didString(),
	/** The collection of the activity record. Ex: site.standard.graph.recommend. */
	collection: /*#__PURE__*/ v.nsidString(),
	/**
	 * When the activity was indexed. Determines the item's position in the feed, even when relatedActivity
	 * contains newer activities.
	 */
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get ref() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
	/**
	 * All available activities on the same page that target content created by this activity, newest first. Ex:
	 * recommendations of a newly published article. Only present on activities that create content. Activities
	 * targeting content created on an earlier page appear as their own feed entries instead.
	 */
	get relatedActivity() {
		return /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(activityItemRelatedActivitySchema));
	},
	get subject() {
		return activitySubjectSchema;
	},
});
const _activityItemRelatedActivitySchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activityItemRelatedActivity'),
	),
	actor: /*#__PURE__*/ v.didString(),
	collection: /*#__PURE__*/ v.nsidString(),
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get ref() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
});
const _activitySubjectSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activitySubject'),
	),
	/**
	 * The Bluesky post associated with the subject, as declared by its author. The referenced post may not be
	 * available.
	 */
	get bskyPostRef() {
		return /*#__PURE__*/ v.optional(ComAtprotoRepoStrongRef.mainSchema);
	},
	/**
	 * The hydrated Bluesky post associated with the subject. Omitted when the post is unavailable to the
	 * viewer. May reflect a newer version of the post than the CID in bskyPostRef.
	 */
	get bskyPostView() {
		return /*#__PURE__*/ v.optional(AppBskyFeedDefs.postViewSchema);
	},
	/** The record backing the view. Ex: the site.standard.document of an article. */
	get ref() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
	get view() {
		return /*#__PURE__*/ v.variant([
			AppBskyEmbedExternal.viewArticleSchema,
			AppBskyEmbedExternal.viewArticlePublicationSchema,
			AppBskyEmbedExternal.viewGallerySchema,
			AppBskyEmbedExternal.viewLivestreamSchema,
		]);
	},
});
const _activitySubjectGroupSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activitySubjectGroup'),
	),
	/**
	 * All activities in the group, newest first.
	 *
	 * @minLength 2
	 */
	get activities() {
		return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(activitySubjectGroupItemSchema), [
			/*#__PURE__*/ v.arrayLength(2),
		]);
	},
	collection: /*#__PURE__*/ v.nsidString(),
	/** When the group's newest activity was indexed. */
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get subject() {
		return activitySubjectSchema;
	},
});
const _activitySubjectGroupItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereTimelineV2#activitySubjectGroupItem'),
	),
	actor: /*#__PURE__*/ v.didString(),
	indexedAt: /*#__PURE__*/ v.datetimeString(),
	get ref() {
		return ComAtprotoRepoStrongRef.mainSchema;
	},
});
const _mainSchema = /*#__PURE__*/ v.query('app.bsky.unspecced.getAtmosphereTimelineV2', {
	params: /*#__PURE__*/ v.object({
		cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			cursor: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
			/**
			 * Activities and activity groups, sorted newest first by indexedAt. Groups and relatedActivity only
			 * contain activities from the same page of results. Activities by actors unavailable to the viewer are
			 * omitted before grouping. Clients should ignore entry types they do not recognize.
			 */
			get feed() {
				return /*#__PURE__*/ v.array(
					/*#__PURE__*/ v.variant([activityActorGroupSchema, activityItemSchema, activitySubjectGroupSchema]),
				);
			},
			/**
			 * Reusable views referenced by feed entries. Views shared across entries appear once to avoid
			 * duplication. Always includes the profile of the actor of every activityItem and activityActorGroup,
			 * plus the profiles of at most the newest 3 distinct actors in each activitySubjectGroup and in each
			 * collection of an activityItem's relatedActivity. Ex: for a subject group of 12 recommendations, only
			 * the profiles of the 3 newest recommenders are included; clients can fetch the rest with
			 * app.bsky.actor.getProfiles.
			 */
			get relatedViews() {
				return /*#__PURE__*/ v.array(/*#__PURE__*/ v.variant([AppBskyActorDefs.profileViewBasicSchema]));
			},
		}),
	},
});

type activityActorGroup$schematype = typeof _activityActorGroupSchema;
type activityActorGroupItem$schematype = typeof _activityActorGroupItemSchema;
type activityItem$schematype = typeof _activityItemSchema;
type activityItemRelatedActivity$schematype = typeof _activityItemRelatedActivitySchema;
type activitySubject$schematype = typeof _activitySubjectSchema;
type activitySubjectGroup$schematype = typeof _activitySubjectGroupSchema;
type activitySubjectGroupItem$schematype = typeof _activitySubjectGroupItemSchema;
type main$schematype = typeof _mainSchema;

export interface activityActorGroupSchema extends activityActorGroup$schematype {}
export interface activityActorGroupItemSchema extends activityActorGroupItem$schematype {}
export interface activityItemSchema extends activityItem$schematype {}
export interface activityItemRelatedActivitySchema extends activityItemRelatedActivity$schematype {}
export interface activitySubjectSchema extends activitySubject$schematype {}
export interface activitySubjectGroupSchema extends activitySubjectGroup$schematype {}
export interface activitySubjectGroupItemSchema extends activitySubjectGroupItem$schematype {}
export interface mainSchema extends main$schematype {}

export const activityActorGroupSchema = _activityActorGroupSchema as activityActorGroupSchema;
export const activityActorGroupItemSchema = _activityActorGroupItemSchema as activityActorGroupItemSchema;
export const activityItemSchema = _activityItemSchema as activityItemSchema;
export const activityItemRelatedActivitySchema =
	_activityItemRelatedActivitySchema as activityItemRelatedActivitySchema;
export const activitySubjectSchema = _activitySubjectSchema as activitySubjectSchema;
export const activitySubjectGroupSchema = _activitySubjectGroupSchema as activitySubjectGroupSchema;
export const activitySubjectGroupItemSchema =
	_activitySubjectGroupItemSchema as activitySubjectGroupItemSchema;
export const mainSchema = _mainSchema as mainSchema;

export interface ActivityActorGroup extends v.InferInput<typeof activityActorGroupSchema> {}
export interface ActivityActorGroupItem extends v.InferInput<typeof activityActorGroupItemSchema> {}
export interface ActivityItem extends v.InferInput<typeof activityItemSchema> {}
export interface ActivityItemRelatedActivity extends v.InferInput<typeof activityItemRelatedActivitySchema> {}
export interface ActivitySubject extends v.InferInput<typeof activitySubjectSchema> {}
export interface ActivitySubjectGroup extends v.InferInput<typeof activitySubjectGroupSchema> {}
export interface ActivitySubjectGroupItem extends v.InferInput<typeof activitySubjectGroupItemSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.unspecced.getAtmosphereTimelineV2': mainSchema;
	}
}
