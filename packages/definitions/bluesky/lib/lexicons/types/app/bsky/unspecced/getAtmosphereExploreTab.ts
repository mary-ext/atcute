import * as ComAtprotoRepoStrongRef from '@atcute/atproto/types/repo/strongRef';
import type {} from '@atcute/lexicons';
import type {} from '@atcute/lexicons/ambient';
import * as v from '@atcute/lexicons/validations';

import * as AppBskyActorDefs from '../actor/defs.ts';
import * as AppBskyEmbedExternal from '../embed/external.ts';
import * as AppBskyFeedDefs from '../feed/defs.ts';

const _announcementBannerSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#announcementBanner'),
	),
	/** @maxLength 4096 */
	description: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	id: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	image: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	overlayColor: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	textColor: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	title: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	url: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
});
const _appCardSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#appCard'),
	),
	/**
	 * The profile banner when available, otherwise the editorial background image.
	 *
	 * @maxLength 4096
	 */
	backgroundImage: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	category: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	description: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	id: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/**
	 * The profile avatar when available, otherwise the editorial logo.
	 *
	 * @maxLength 4096
	 */
	logo: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/**
	 * Deprecated. Retained for compatibility.
	 *
	 * @deprecated
	 * @maxLength 4096
	 */
	overlayColor: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/**
	 * The app's optional Bluesky account profile. Omitted when no profile is configured or the profile is
	 * unavailable.
	 */
	get profile() {
		return /*#__PURE__*/ v.optional(AppBskyActorDefs.profileViewDetailedSchema);
	},
	/**
	 * Deprecated. Retained for compatibility.
	 *
	 * @deprecated
	 * @maxLength 4096
	 */
	textColor: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	title: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.string(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
	/** @maxLength 4096 */
	url: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.constrain(/*#__PURE__*/ v.genericUriString(), [/*#__PURE__*/ v.stringLength(0, 4096)]),
	),
});
const _articleItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#articleItem'),
	),
	/**
	 * The Bluesky post associated with the article, as declared by its author. The referenced post may not be
	 * available.
	 */
	get bskyPostRef() {
		return /*#__PURE__*/ v.optional(ComAtprotoRepoStrongRef.mainSchema);
	},
	/**
	 * Deprecated. Retained for compatibility; always false.
	 *
	 * @deprecated
	 */
	featured: /*#__PURE__*/ v.boolean(),
	get view() {
		return AppBskyEmbedExternal.viewArticleSchema;
	},
	/**
	 * The hydrated Bluesky post associated with the article, as declared by its author. Omitted when the post
	 * is unavailable to the viewer.
	 */
	get viewBskyPost() {
		return /*#__PURE__*/ v.optional(AppBskyFeedDefs.postViewSchema);
	},
});
const _articleListSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#articleList'),
	),
	get items() {
		return /*#__PURE__*/ v.array(articleItemSchema);
	},
	/**
	 * Snowflake for this list's recommendation, use when submitting recommendation events. Omitted when the
	 * list is not algorithmically recommended.
	 */
	recIdStr: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
});
const _galleryItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#galleryItem'),
	),
	/**
	 * Deprecated. Retained for compatibility; always false.
	 *
	 * @deprecated
	 */
	featured: /*#__PURE__*/ v.boolean(),
	get view() {
		return AppBskyEmbedExternal.viewGallerySchema;
	},
});
const _galleryListSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#galleryList'),
	),
	get items() {
		return /*#__PURE__*/ v.array(galleryItemSchema);
	},
	/**
	 * Snowflake for this list's recommendation, use when submitting recommendation events. Omitted when the
	 * list is not algorithmically recommended.
	 */
	recIdStr: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
});
const _livestreamItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#livestreamItem'),
	),
	/**
	 * The Bluesky post that announced the livestream, as declared by its author. The referenced post may not be
	 * available.
	 */
	get bskyPostRef() {
		return /*#__PURE__*/ v.optional(ComAtprotoRepoStrongRef.mainSchema);
	},
	/**
	 * Deprecated. Retained for compatibility; always false.
	 *
	 * @deprecated
	 */
	featured: /*#__PURE__*/ v.boolean(),
	get view() {
		return AppBskyEmbedExternal.viewLivestreamSchema;
	},
	/**
	 * The hydrated Bluesky post that announced the livestream, as declared by its author. Omitted when the post
	 * is unavailable to the viewer.
	 */
	get viewBskyPost() {
		return /*#__PURE__*/ v.optional(AppBskyFeedDefs.postViewSchema);
	},
});
const _livestreamListSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#livestreamList'),
	),
	get items() {
		return /*#__PURE__*/ v.array(livestreamItemSchema);
	},
	/**
	 * Snowflake for this list's recommendation, use when submitting recommendation events. Omitted when the
	 * list is not algorithmically recommended.
	 */
	recIdStr: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
});
const _mainSchema = /*#__PURE__*/ v.query('app.bsky.unspecced.getAtmosphereExploreTab', {
	params: /*#__PURE__*/ v.object({
		/**
		 * Preferred languages for article and photo gallery recommendations when their algorithmic
		 * recommendations are enabled. Ignored otherwise.
		 */
		langs: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.array(/*#__PURE__*/ v.languageCodeString())),
	}),
	output: {
		type: 'lex',
		schema: /*#__PURE__*/ v.object({
			get announcementBanner() {
				return /*#__PURE__*/ v.optional(announcementBannerSchema);
			},
			/** @maxLength 100 */
			get apps() {
				return /*#__PURE__*/ v.constrain(/*#__PURE__*/ v.array(appCardSchema), [
					/*#__PURE__*/ v.arrayLength(0, 100),
				]);
			},
			get articles() {
				return articleListSchema;
			},
			get livestreams() {
				return livestreamListSchema;
			},
			get photos() {
				return galleryListSchema;
			},
			get publications() {
				return publicationListSchema;
			},
		}),
	},
});
const _publicationItemSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#publicationItem'),
	),
	/**
	 * Deprecated. Retained for compatibility; always false.
	 *
	 * @deprecated
	 */
	featured: /*#__PURE__*/ v.boolean(),
	get view() {
		return AppBskyEmbedExternal.viewArticlePublicationSchema;
	},
});
const _publicationListSchema = /*#__PURE__*/ v.object({
	$type: /*#__PURE__*/ v.optional(
		/*#__PURE__*/ v.literal('app.bsky.unspecced.getAtmosphereExploreTab#publicationList'),
	),
	get items() {
		return /*#__PURE__*/ v.array(publicationItemSchema);
	},
	/**
	 * Snowflake for this list's recommendation, use when submitting recommendation events. Omitted when the
	 * list is not algorithmically recommended.
	 */
	recIdStr: /*#__PURE__*/ v.optional(/*#__PURE__*/ v.string()),
});

type announcementBanner$schematype = typeof _announcementBannerSchema;
type appCard$schematype = typeof _appCardSchema;
type articleItem$schematype = typeof _articleItemSchema;
type articleList$schematype = typeof _articleListSchema;
type galleryItem$schematype = typeof _galleryItemSchema;
type galleryList$schematype = typeof _galleryListSchema;
type livestreamItem$schematype = typeof _livestreamItemSchema;
type livestreamList$schematype = typeof _livestreamListSchema;
type main$schematype = typeof _mainSchema;
type publicationItem$schematype = typeof _publicationItemSchema;
type publicationList$schematype = typeof _publicationListSchema;

export interface announcementBannerSchema extends announcementBanner$schematype {}
export interface appCardSchema extends appCard$schematype {}
export interface articleItemSchema extends articleItem$schematype {}
export interface articleListSchema extends articleList$schematype {}
export interface galleryItemSchema extends galleryItem$schematype {}
export interface galleryListSchema extends galleryList$schematype {}
export interface livestreamItemSchema extends livestreamItem$schematype {}
export interface livestreamListSchema extends livestreamList$schematype {}
export interface mainSchema extends main$schematype {}
export interface publicationItemSchema extends publicationItem$schematype {}
export interface publicationListSchema extends publicationList$schematype {}

export const announcementBannerSchema = _announcementBannerSchema as announcementBannerSchema;
export const appCardSchema = _appCardSchema as appCardSchema;
export const articleItemSchema = _articleItemSchema as articleItemSchema;
export const articleListSchema = _articleListSchema as articleListSchema;
export const galleryItemSchema = _galleryItemSchema as galleryItemSchema;
export const galleryListSchema = _galleryListSchema as galleryListSchema;
export const livestreamItemSchema = _livestreamItemSchema as livestreamItemSchema;
export const livestreamListSchema = _livestreamListSchema as livestreamListSchema;
export const mainSchema = _mainSchema as mainSchema;
export const publicationItemSchema = _publicationItemSchema as publicationItemSchema;
export const publicationListSchema = _publicationListSchema as publicationListSchema;

export interface AnnouncementBanner extends v.InferInput<typeof announcementBannerSchema> {}
export interface AppCard extends v.InferInput<typeof appCardSchema> {}
export interface ArticleItem extends v.InferInput<typeof articleItemSchema> {}
export interface ArticleList extends v.InferInput<typeof articleListSchema> {}
export interface GalleryItem extends v.InferInput<typeof galleryItemSchema> {}
export interface GalleryList extends v.InferInput<typeof galleryListSchema> {}
export interface LivestreamItem extends v.InferInput<typeof livestreamItemSchema> {}
export interface LivestreamList extends v.InferInput<typeof livestreamListSchema> {}
export interface PublicationItem extends v.InferInput<typeof publicationItemSchema> {}
export interface PublicationList extends v.InferInput<typeof publicationListSchema> {}

export interface $params extends v.InferInput<mainSchema['params']> {}
export interface $output extends v.InferXRPCBodyInput<mainSchema['output']> {}

declare module '@atcute/lexicons/ambient' {
	interface XRPCQueries {
		'app.bsky.unspecced.getAtmosphereExploreTab': mainSchema;
	}
}
