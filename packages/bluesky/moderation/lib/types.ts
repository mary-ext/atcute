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

/** moderation label from a labeler or author */
export type Label = ComAtprotoLabelDefs.Label;

// #region surfaces

/** whether a subject is shown in a listing or opened directly */
export type DisplayMode = 'list' | 'view';

/** badge severity shown on visible content or profiles */
export type BadgeLevel = 'alert' | 'inform';

/**
 * why a cover cannot be revealed by the viewer
 *
 * - `'forced'`: non-overridable label (e.g. `!hide`, `!no-unauthenticated`)
 * - `'adult'`: adult-only label while adult content is disabled
 * - `'blocked'`: block relationship
 */
export type NoOverrideReason = 'forced' | 'adult' | 'blocked';

/** how a cause affects content surfaces (posts, lists, feeds, external embeds, records) */
export interface ContentSurfaceEffects {
	/** omit the subject from content lists */
	filter?: boolean;
	/** cover the content body in lists only, or in direct views too */
	cover?: 'list' | 'always';
	/** cover embedded media (images, video) */
	media?: boolean;
	/** badges shown when the content is not covered (or after reveal) */
	badge?: {
		/** badge in list views */
		readonly list?: BadgeLevel;
		/** badge in direct views */
		readonly view?: BadgeLevel;
	};
}

/** how a cause affects profile surfaces (accounts, profile cards, profile pages) */
export interface ProfileSurfaceEffects {
	/** omit the profile from profile lists */
	filter?: boolean;
	/** cover the profile in lists only, or on the profile page too */
	cover?: 'list' | 'always';
	/** cover the profile's avatar and banner */
	media?: boolean;
	/** cover the profile's display name and bio */
	text?: boolean;
	/** badges shown when the profile is not covered (or after reveal) */
	badge?: {
		/** badge in list views */
		readonly list?: BadgeLevel;
		/** badge in direct views */
		readonly view?: BadgeLevel;
	};
}

/** how a moderation cause affects content and profile UI surfaces */
export interface SurfaceEffects {
	/** effects on content surfaces */
	readonly content?: ContentSurfaceEffects;
	/** effects on profile surfaces */
	readonly profile?: ProfileSurfaceEffects;
}

// #endregion

// #region labels

/** part of an account or content a label applies to */
export type LabelTarget = 'account' | 'profile' | 'content';

/** user preference for a label */
export type LabelPreference = 'ignore' | 'warn' | 'hide';

/** how strongly a label blurs content */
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
	/** default user preference */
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
	/** timestamp in milliseconds after which the filter is ignored */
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
	/** non-overridable labels and adult-only labels with adult content disabled */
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
	/** warn labels that cover in lists or media only */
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
	/** interpreted definition for the label */
	labelDef: InterpretedLabelDefinition;
	/** target the label was evaluated against */
	target: LabelTarget;
	/** resolved preference for the label */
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
	/** mute source: a mute list, direct account mute, or client-side temporary mute */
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
 * augment this interface via module augmentation to type custom causes.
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
 * decisions are plain arrays and can be filtered or concatenated directly.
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

/** external embed views that carry moderation labels */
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
	/** record URI; its DID is used as the owner when canonical and `author` is omitted */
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
	/** whether this part belongs to the viewer */
	isMe: boolean;
	/**
	 * whether the top-level subject belongs to the viewer
	 *
	 * features check this to decide whether to suppress or relax restrictions on the viewer's own content.
	 */
	isOwnSubject: boolean;
}

/** context metadata passed to label hooks */
export interface LabelScope extends ModerationScope {
	/** target the labels apply to */
	target: LabelTarget;
}

/** callback that collects causes emitted by a feature */
export type CauseSink = (cause: ModerationCause) => void;

/**
 * composable moderation capability whose hooks are invoked by subject functions
 *
 * hooks are responsible for honoring `scope.isOwnSubject` (and `scope.isMe` for `account`) when a rule should
 * not restrict the viewer's own content.
 */
export interface ModerationFeature {
	/** called for labels attached to a subject or account */
	labels?(labels: readonly Label[], scope: LabelScope, sink: CauseSink): void;
	/** called for an account associated with a subject, including quoted post authors */
	account?(account: AccountSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for the top-level post being moderated (not for quoted posts) */
	post?(post: PostSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for a user list */
	list?(list: ListSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for a feed generator */
	feedGenerator?(feed: FeedGeneratorSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for a starter pack */
	starterPack?(pack: StarterPackSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for a notification */
	notification?(notification: NotificationSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for an external embed view */
	externalView?(view: ExternalViewSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for an account live status */
	status?(status: StatusSubject, scope: ModerationScope, sink: CauseSink): void;
	/** called for an arbitrary AT Protocol record */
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
