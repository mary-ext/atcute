import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type {
	AnyListView,
	AnyStarterPackView,
	AppBskyActorDefs,
	AppBskyEmbedExternal,
	AppBskyFeedDefs,
	AppBskyGraphDefs,
	AppBskyNotificationListNotifications,
} from '@atcute/bluesky';
import type { Did, GenericUri, ResourceUri } from '@atcute/lexicons';

/** moderation label */
export type Label = ComAtprotoLabelDefs.Label;

// #region surfaces

/** display mode for UI resolution (`'list'` for listings, `'view'` for direct views) */
export type DisplayMode = 'list' | 'view';

/** badge severity shown on visible content or profiles */
export type BadgeLevel = 'alert' | 'inform';

/**
 * why a cover cannot be revealed by the viewer, in precedence order
 *
 * - `'forced'`: non-overridable label (e.g. `!hide`, `!no-unauthenticated`)
 * - `'blocked'`: block relationship
 * - `'adult'`: adult-only label while adult content is disabled
 */
export type NoOverrideReason = 'forced' | 'adult' | 'blocked';

/** how a cause affects content surfaces (posts, lists, feeds, external embeds, records) */
export interface ContentSurfaceEffects {
	/** omit from content lists */
	filter?: boolean;
	/** cover the content body in list mode only, or in view mode too */
	cover?: 'list' | 'always';
	/** cover embedded media (images, video) */
	media?: boolean;
	/** badges shown when not covered or after reveal */
	badge?: {
		/** badge in list mode */
		readonly list?: BadgeLevel;
		/** badge in view mode */
		readonly view?: BadgeLevel;
	};
}

/** how a cause affects profile surfaces (accounts, profile cards, profile pages) */
export interface ProfileSurfaceEffects {
	/** omit from profile lists */
	filter?: boolean;
	/** cover the profile in list mode only, or on profile pages too */
	cover?: 'list' | 'always';
	/** cover avatar and banner */
	media?: boolean;
	/** cover display name and bio */
	text?: boolean;
	/** badges shown when not covered or after reveal */
	badge?: {
		/** badge in list mode */
		readonly list?: BadgeLevel;
		/** badge in view mode */
		readonly view?: BadgeLevel;
	};
}

/** how a moderation cause affects content and profile surfaces */
export interface SurfaceEffects {
	/** effects on content surfaces */
	readonly content?: ContentSurfaceEffects;
	/** effects on profile surfaces */
	readonly profile?: ProfileSurfaceEffects;
}

// #endregion

// #region labels

/**
 * target scope a label applies to (`'account'` for DIDs, `'profile'` for profile records, `'content'` for
 * other subjects)
 */
export type LabelTarget = 'account' | 'profile' | 'content';

/** viewer preference for a label */
export type LabelPreference = 'ignore' | 'warn' | 'hide';

/** blur behavior of a label (`'forced'` is reserved for system labels) */
export type BlurLevel = 'none' | 'media' | 'content' | 'forced';

/** badge severity for a label */
export type SeverityLevel = 'none' | 'inform' | 'alert';

/** localized name and description for a label */
export interface LabelLocale {
	/** BCP-47 language tag */
	lang: string;
	/** display name */
	name: string;
	/** description */
	description: string;
}

/** interpreted label value definition */
export interface InterpretedLabelDefinition {
	/** label identifier */
	identifier: string;
	/** default preference */
	defaultPref: LabelPreference;
	/** blur level */
	blur: BlurLevel;
	/** badge severity */
	severity: SeverityLevel;
	/** bitmask of `LabelFlags` */
	flags: number;
	/** localized label strings */
	locales: LabelLocale[];
}

/** label definitions keyed by identifier */
export type InterpretedLabelMapping = Record<string, InterpretedLabelDefinition>;

// #endregion

// #region keywords

/** compiled keyword filter */
export interface KeywordFilter {
	/** unique filter identifier */
	id?: string;
	/** display label or original keyword */
	name?: string;
	/** expiry timestamp in milliseconds; ignored once reached */
	expiresAt?: number;
	/** compiled regular expression */
	pattern: RegExp;
	/** bitmask of `KeywordFilterFlags` */
	flags: number;
}

// #endregion

// #region causes

/** cause priority levels; lower values sort first */
export const ModerationPriority = {
	/** non-overridable labels and adult-only labels when adult content is disabled */
	Forced: 1,
	/** labels set to hide */
	Hide: 2,
	/** viewer blocking the subject */
	Blocking: 3,
	/** subject blocking the viewer */
	BlockedBy: 4,
	/** warn labels that cover in both list and view modes */
	WarnHigh: 5,
	/** account mutes, keyword filters, and hidden posts */
	Mute: 6,
	/** warn labels that cover only in list mode or on media */
	WarnMedium: 7,
	/** badge-only labels */
	Inform: 8,
} as const;
export type ModerationPriority = (typeof ModerationPriority)[keyof typeof ModerationPriority];

/** common fields on every moderation cause */
export interface ModerationCauseBase {
	/** cause discriminant; built-in types are registered in {@link ModerationCauseRegistry} */
	type: string;
	/** URI or DID of the subject that produced this cause */
	subject?: string;
	/** sort priority; lower values sort first (see {@link ModerationPriority}) */
	priority: number;

	/** UI surface effects produced by this cause */
	effects: SurfaceEffects;
	/** reason covers cannot be revealed, or false if revealable */
	noOverride: NoOverrideReason | false;
	/**
	 * whether this cause came from embedded content (such as a quoted post)
	 *
	 * downgraded causes still filter lists, but never produce covers or badges.
	 */
	downgraded: boolean;
}

/** cause produced by a moderation label */
export interface LabelModerationCause extends ModerationCauseBase {
	type: 'label';
	/** URI or DID the label was applied to (matches `label.uri`) */
	subject: GenericUri;
	/** labeler DID, or null for self-applied labels */
	source: Did | null;
	/** raw label */
	label: Label;
	/** interpreted label definition */
	labelDef: InterpretedLabelDefinition;
	/** target the label was evaluated against */
	target: LabelTarget;
	/** resolved preference */
	pref: LabelPreference;
}

/** cause produced by the viewer blocking the subject */
export interface BlockingModerationCause extends ModerationCauseBase {
	type: 'blocking';
	/** blocked account DID */
	subject: Did;
	/** moderation list causing the block, or null for a direct block */
	source: AppBskyGraphDefs.ListViewBasic | null;
}

/** cause produced by the subject blocking the viewer */
export interface BlockedByModerationCause extends ModerationCauseBase {
	type: 'blocked-by';
	/** DID of the account blocking the viewer */
	subject: Did;
}

/** cause produced by the viewer muting the subject */
export interface MutedModerationCause extends ModerationCauseBase {
	type: 'muted';
	/** muted account DID */
	subject: Did;
	/** mute source: a mute list, direct mute, or client-side temporary mute */
	source: { type: 'list'; list: AppBskyGraphDefs.ListViewBasic } | { type: 'direct' } | { type: 'temporary' };
}

/** cause produced by a keyword filter match */
export interface MutedKeywordModerationCause extends ModerationCauseBase {
	type: 'muted-keyword';
	/** URI of the matching subject */
	subject: GenericUri;
	/** matching keyword filter */
	source: KeywordFilter;
}

/** cause produced by a post hidden by the viewer */
export interface HiddenModerationCause extends ModerationCauseBase {
	type: 'hidden';
	/** URI of the hidden post (the post itself or a quoted post) */
	subject: ResourceUri;
}

/**
 * maps cause discriminants to cause shapes
 *
 * augment this interface via module augmentation to register custom cause types.
 *
 * @example
 * 	declare module '@atcute/bluesky-moderation' {
 * 		interface ModerationCauseRegistry {
 * 			'reply-hidden': ReplyHiddenCause;
 * 		}
 * 	}
 */
export interface ModerationCauseRegistry {
	label: LabelModerationCause;
	blocking: BlockingModerationCause;
	'blocked-by': BlockedByModerationCause;
	muted: MutedModerationCause;
	'muted-keyword': MutedKeywordModerationCause;
	hidden: HiddenModerationCause;
}

/** union of all registered moderation causes */
export type ModerationCause = ModerationCauseRegistry[keyof ModerationCauseRegistry];

/**
 * causes applying to a subject
 *
 * plain arrays that can be filtered or concatenated directly; causes are sorted by priority when resolved via
 * `resolveContent` or `resolveProfile`.
 */
export type ModerationDecision = readonly ModerationCause[];

// #endregion

// #region subjects

/** minimal account shape for moderation; satisfied by any Bluesky profile view */
export interface AccountSubject {
	/** account DID */
	did: Did;
	/** account and profile labels */
	labels?: Label[];
	/** viewer relationship state */
	viewer?: AppBskyActorDefs.ViewerState;
}

/** account with an optional live status */
export interface StatusSubject extends AccountSubject {
	/** live status view */
	status?: AppBskyActorDefs.StatusView;
}

/** external embed view that carries moderation labels */
export type ExternalViewSubject =
	| AppBskyEmbedExternal.ViewArticle
	| AppBskyEmbedExternal.ViewArticlePublication
	| AppBskyEmbedExternal.ViewExternal
	| AppBskyEmbedExternal.ViewGallery
	| AppBskyEmbedExternal.ViewLivestream;

/** feed generator view subject */
export type FeedGeneratorSubject = AppBskyFeedDefs.GeneratorView;

/** user list view subject */
export type ListSubject = AnyListView;

/** starter pack view subject */
export type StarterPackSubject = AnyStarterPackView;

/** notification subject */
export type NotificationSubject = AppBskyNotificationListNotifications.Notification;

/** post view subject */
export type PostSubject = AppBskyFeedDefs.PostView;

/** arbitrary AT Protocol record subject */
export interface RecordSubject {
	/** record URI; its repo DID is used as the owner when canonical and `author` is omitted */
	uri: ResourceUri;
	/** labels on the record */
	labels?: readonly Label[];
	/** record owner's account, if available */
	author?: AccountSubject;
}

// #endregion

// #region features

/** top-level subject kind being moderated */
export type SubjectKind =
	| 'profile'
	| 'post'
	| 'list'
	| 'feed-generator'
	| 'starter-pack'
	| 'notification'
	| 'external-view'
	| 'status'
	| 'record';

/** context metadata passed to feature hooks */
export interface ModerationScope {
	/** active moderation context */
	context: ModerationContext;
	/** top-level subject kind */
	subjectKind: SubjectKind;
	/** account owning this part (e.g. a quoted post's author), if known */
	owner: AccountSubject | undefined;
	/** whether `owner` is the viewer */
	isMe: boolean;
	/**
	 * whether the top-level subject belongs to the viewer
	 *
	 * differs from `isMe` for embedded subjects (e.g. a quoted post by someone else inside the viewer's own
	 * post has `isMe: false` and `isOwnSubject: true`), including external views moderated with their embedding
	 * post.
	 */
	isOwnSubject: boolean;
	/** post embedding the external view, when given to `moderateExternalView` */
	post?: PostSubject | undefined;
}

/** context metadata passed to label hooks */
export interface LabelScope extends ModerationScope {
	/** target scope the labels apply to */
	target: LabelTarget;
}

/** callback that collects causes emitted by a feature */
export type CauseSink = (cause: ModerationCause) => void;

/**
 * composable moderation capability whose hooks are invoked by subject functions
 *
 * hooks are responsible for honoring `scope.isOwnSubject` (and `scope.isMe` in `account`) when a rule should
 * not restrict the viewer's own content.
 *
 * @example
 * 	const withHiddenReplies = (uris: ReadonlySet<ResourceUri>): ModerationFeature => ({
 * 		post(post, scope, sink) {
 * 			if (!scope.isOwnSubject && uris.has(post.uri)) {
 * 				sink({
 * 					type: 'reply-hidden',
 * 					subject: post.uri,
 * 					priority: ModerationPriority.Mute,
 * 					effects: { content: { filter: true, cover: 'always' } },
 * 					noOverride: false,
 * 					downgraded: false,
 * 				});
 * 			}
 * 		},
 * 	});
 */
export interface ModerationFeature {
	/**
	 * called for labels attached to a subject or account
	 *
	 * @param labels labels to evaluate
	 * @param scope scope including label target
	 * @param sink callback to emit causes
	 */
	labels?(labels: readonly Label[], scope: LabelScope, sink: CauseSink): void;
	/**
	 * called for an account associated with a subject, including quoted post authors
	 *
	 * @param account account to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	account?(account: AccountSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for the top-level post being moderated (including a quoted post passed directly to `moderatePost`,
	 * but not nested quotes)
	 *
	 * @param post post to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	post?(post: PostSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for a user list
	 *
	 * @param list list to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	list?(list: ListSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for a feed generator
	 *
	 * @param feed feed generator to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	feedGenerator?(feed: FeedGeneratorSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for a starter pack
	 *
	 * @param pack starter pack to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	starterPack?(pack: StarterPackSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for a notification
	 *
	 * @param notification notification to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	notification?(notification: NotificationSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for an external embed view
	 *
	 * @param view external embed view to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	externalView?(view: ExternalViewSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for an account live status
	 *
	 * @param status account with live status to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	status?(status: StatusSubject, scope: ModerationScope, sink: CauseSink): void;
	/**
	 * called for an arbitrary AT Protocol record
	 *
	 * @param record record subject to evaluate
	 * @param scope moderation scope
	 * @param sink callback to emit causes
	 */
	record?(record: RecordSubject, scope: ModerationScope, sink: CauseSink): void;
}

/** immutable moderation context */
export interface ModerationContext {
	/** signed-in viewer DID, or undefined when signed out */
	readonly viewerDid: Did | undefined;
	/** active moderation features */
	readonly features: readonly ModerationFeature[];
}

// #endregion
