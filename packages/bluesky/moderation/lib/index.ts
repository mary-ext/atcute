export {
	createModerationContext,
	downgradeDecision,
	type CreateModerationContextOptions,
} from './context.ts';

export {
	BUILTIN_LABELS,
	getLabelStrings,
	interpretLabelerDefinition,
	interpretLabelerDefinitions,
	interpretLabelPreferences,
	interpretLabelValueDefinition,
	LabelFlags,
	lookupLabelDefinition,
	resolveLabelPreference,
	withLabels,
	type InterpretLabelPreferencesOptions,
	type LabelPreferences,
	type WithLabelsOptions,
} from './features/labels.ts';
export { withRelationships } from './features/relationships.ts';
export { withTemporaryMutes } from './features/temporary-mutes.ts';
export { interpretHiddenPosts, withHiddenPosts } from './features/hidden-posts.ts';
export {
	createKeywordPattern,
	interpretKeywordFilters,
	interpretMutedWordPreference,
	interpretMutedWordPreferences,
	KeywordFilterFlags,
	matchKeywordFilters,
	withKeywordFilters,
	type KeywordInput,
	type KeywordMatch,
	type WithKeywordFiltersOptions,
} from './features/keyword-filters.ts';

export { moderateExternalView, type ModerateExternalViewOptions } from './subjects/external-view.ts';
export { moderateFeedGenerator } from './subjects/feed-generator.ts';
export { moderateList } from './subjects/list.ts';
export { moderateNotification } from './subjects/notification.ts';
export { moderatePost } from './subjects/post.ts';
export { moderateProfile } from './subjects/profile.ts';
export { moderateRecord } from './subjects/record.ts';
export { moderateStarterPack } from './subjects/starter-pack.ts';
export { moderateStatus } from './subjects/status.ts';

export {
	getBadgeKey,
	getCauseKey,
	getCoverKey,
	isHidden,
	mergeCovers,
	resolveContent,
	resolveProfile,
	shouldFilter,
	type ContentListModeration,
	type ContentModeration,
	type ContentViewModeration,
	type Cover,
	type ProfileListModeration,
	type ProfileModeration,
	type ProfileViewModeration,
} from './ui.ts';

export {
	ModerationPriority,
	type AccountSubject,
	type BadgeLevel,
	type BlockedByModerationCause,
	type BlockingModerationCause,
	type BlurLevel,
	type CauseSink,
	type ContentSurfaceEffects,
	type DisplayMode,
	type ExternalViewSubject,
	type FeedGeneratorSubject,
	type HiddenModerationCause,
	type InterpretedLabelDefinition,
	type InterpretedLabelMapping,
	type KeywordFilter,
	type Label,
	type LabelLocale,
	type LabelModerationCause,
	type LabelPreference,
	type LabelScope,
	type LabelTarget,
	type ListSubject,
	type ModerationCause,
	type ModerationCauseBase,
	type ModerationCauseRegistry,
	type ModerationContext,
	type ModerationDecision,
	type ModerationFeature,
	type ModerationScope,
	type MutedKeywordModerationCause,
	type MutedModerationCause,
	type NoOverrideReason,
	type NotificationSubject,
	type PostSubject,
	type ProfileSurfaceEffects,
	type RecordSubject,
	type SeverityLevel,
	type StarterPackSubject,
	type StatusSubject,
	type SubjectKind,
	type SurfaceEffects,
} from './types.ts';
