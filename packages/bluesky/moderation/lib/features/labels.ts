import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type { AppBskyActorDefs, AppBskyLabelerDefs } from '@atcute/bluesky';
import type { Did } from '@atcute/lexicons';

import {
	type BadgeLevel,
	type BlurLevel,
	type ContentSurfaceEffects,
	type InterpretedLabelDefinition,
	type InterpretedLabelMapping,
	type Label,
	type LabelLocale,
	type LabelPreference,
	type LabelTarget,
	type ModerationFeature,
	ModerationPriority,
	type NoOverrideReason,
	type ProfileSurfaceEffects,
	type SeverityLevel,
	type SurfaceEffects,
} from '../types.ts';

// #region constants

const FLAG_NONE = 0;
const FLAG_NO_OVERRIDE = 1;
const FLAG_NO_CONFIGURABLE = 2;
const FLAG_NO_SELF = 4;
const FLAG_ADULT_ONLY = 8;
const FLAG_UNAUTHENTICATED_ONLY = 16;

/** bitmask flags for a label definition */
export const LabelFlags = {
	/** no flags */
	None: FLAG_NONE,

	/** covers cannot be revealed */
	NoOverride: FLAG_NO_OVERRIDE,
	/** preference cannot be changed by the viewer */
	NoConfigurable: FLAG_NO_CONFIGURABLE,
	/** ignored when self-applied by the author */
	NoSelf: FLAG_NO_SELF,
	/** requires adult content to be enabled; forced to hide otherwise */
	AdultOnly: FLAG_ADULT_ONLY,
	/** only applies when signed out */
	UnauthenticatedOnly: FLAG_UNAUTHENTICATED_ONLY,
} as const;
export type LabelFlags = (typeof LabelFlags)[keyof typeof LabelFlags];

const GRAPHIC_MEDIA_LABEL: InterpretedLabelDefinition = {
	identifier: 'graphic-media',
	defaultPref: 'warn',
	blur: 'media',
	severity: 'none',
	flags: FLAG_ADULT_ONLY,
	locales: [],
};

/** built-in Bluesky label definitions */
export const BUILTIN_LABELS: InterpretedLabelMapping = {
	'!hide': {
		identifier: '!hide',
		defaultPref: 'hide',
		blur: 'forced',
		severity: 'alert',
		flags: FLAG_NO_OVERRIDE | FLAG_NO_CONFIGURABLE | FLAG_NO_SELF,
		locales: [],
	},
	'!warn': {
		identifier: '!warn',
		defaultPref: 'warn',
		blur: 'forced',
		severity: 'none',
		flags: FLAG_NO_CONFIGURABLE | FLAG_NO_SELF,
		locales: [],
	},
	'!no-unauthenticated': {
		identifier: '!no-unauthenticated',
		defaultPref: 'hide',
		blur: 'forced',
		severity: 'none',
		flags: FLAG_NO_OVERRIDE | FLAG_NO_CONFIGURABLE | FLAG_UNAUTHENTICATED_ONLY,
		locales: [],
	},

	porn: {
		identifier: 'porn',
		defaultPref: 'warn',
		blur: 'media',
		severity: 'none',
		flags: FLAG_ADULT_ONLY,
		locales: [],
	},
	sexual: {
		identifier: 'sexual',
		defaultPref: 'warn',
		blur: 'media',
		severity: 'none',
		flags: FLAG_ADULT_ONLY,
		locales: [],
	},
	'graphic-media': GRAPHIC_MEDIA_LABEL,
	gore: GRAPHIC_MEDIA_LABEL,
	nudity: {
		identifier: 'nudity',
		defaultPref: 'warn',
		blur: 'media',
		severity: 'none',
		flags: FLAG_ADULT_ONLY,
		locales: [],
	},
};

const CUSTOM_LABEL_RE = /^[a-z-]+$/;

// #endregion

// #region surface effects

const BADGE_BOTH: Record<BadgeLevel, { readonly list: BadgeLevel; readonly view: BadgeLevel }> = {
	alert: { list: 'alert', view: 'alert' },
	inform: { list: 'inform', view: 'inform' },
};

const BADGE_VIEW: Record<BadgeLevel, { readonly view: BadgeLevel }> = {
	alert: { view: 'alert' },
	inform: { view: 'inform' },
};

const computeLabelEffects = ({
	def,
	target,
	shouldFilter,
}: {
	def: InterpretedLabelDefinition;
	target: LabelTarget;
	shouldFilter: boolean;
}): SurfaceEffects => {
	const isAdultOnly = !!(def.flags & FLAG_ADULT_ONLY);
	const isNoOverride = !!(def.flags & FLAG_NO_OVERRIDE);
	const filterAccount = shouldFilter && target === 'account';
	const filterContent = shouldFilter && target !== 'profile';

	const badgeBoth = def.severity === 'none' ? undefined : BADGE_BOTH[def.severity];
	const badgeView = def.severity === 'none' ? undefined : BADGE_VIEW[def.severity];

	let content: ContentSurfaceEffects | undefined;
	let profile: ProfileSurfaceEffects | undefined;

	switch (def.blur) {
		case 'forced': {
			if (target !== 'profile') {
				content = { filter: filterContent, cover: 'always' };
			}

			if (target === 'account') {
				profile = isNoOverride
					? { filter: filterAccount, cover: 'always', media: true, text: true }
					: { filter: filterAccount, cover: 'always', media: true };
			} else if (target === 'profile') {
				profile = { media: true, text: true };
			}

			break;
		}
		case 'content': {
			if (target !== 'profile') {
				content = {
					filter: filterContent,
					cover: isAdultOnly ? 'always' : 'list',
					badge: isAdultOnly ? undefined : badgeView,
				};
			}

			if (target !== 'content') {
				profile = { filter: filterAccount, badge: badgeBoth };
			}

			break;
		}
		case 'media': {
			if (target === 'content') {
				content = { filter: filterContent, media: true };
			} else {
				if (filterContent) {
					content = { filter: true };
				}

				profile = { filter: filterAccount, media: true, badge: badgeBoth };
			}

			break;
		}
		case 'none': {
			if (target !== 'profile') {
				content = { filter: filterContent, badge: badgeBoth };
			}

			if (target !== 'content') {
				profile = { filter: filterAccount, badge: badgeBoth };
			}

			break;
		}
	}

	return { content, profile };
};

// #endregion

// #region feature

/** viewer's moderation label preferences */
export interface LabelPreferences {
	/** whether adult content is enabled */
	adultContentEnabled: boolean;
	/** global label preferences across labelers and self-applied labels */
	global?: Record<string, LabelPreference | undefined>;
	/** subscribed labelers and their per-label overrides; unsubscribed labelers are ignored */
	labelers: { [D in Did]?: Record<string, LabelPreference | undefined> };
}

/** options for {@link withLabels} */
export interface WithLabelsOptions {
	/** viewer's label preferences */
	preferences: LabelPreferences;
	/** custom label definitions keyed by labeler DID */
	definitions?: { [D in Did]?: InterpretedLabelMapping };
}

const resolveActiveLabels = (labels: readonly Label[]): readonly Label[] => {
	let hasNeg = false;
	for (let idx = 0, len = labels.length; idx < len; idx++) {
		if (labels[idx]!.neg) {
			hasNeg = true;
			break;
		}
	}

	if (!hasNeg) {
		return labels;
	}

	const latest = new Map<string, { label: Label; ts: number }>();

	for (let idx = 0, len = labels.length; idx < len; idx++) {
		const label = labels[idx]!;
		const key = `${label.src}\0${label.uri}\0${label.val}`;
		const ts = Date.parse(label.cts);
		const prev = latest.get(key);

		if (prev === undefined || Number.isNaN(ts) || Number.isNaN(prev.ts) || ts >= prev.ts) {
			latest.set(key, { label, ts });
		}
	}

	const active: Label[] = [];
	for (const { label } of latest.values()) {
		if (!label.neg) {
			active.push(label);
		}
	}

	return active;
};

/**
 * evaluates labels against the viewer's preferences and labeler definitions
 *
 * honors expiration (`exp`) and negation (`neg`), ignores unsubscribed labelers, and treats labels whose
 * `src` matches `scope.owner?.did` as self-applied. viewer-owned subjects are never filtered or locked behind
 * `noOverride`.
 *
 * @param options label preferences and custom definitions
 * @returns label moderation feature
 */
export const withLabels = ({ preferences, definitions }: WithLabelsOptions): ModerationFeature => {
	return {
		labels(rawLabels, scope, sink) {
			const viewerDid = scope.context.viewerDid;
			const labels = resolveActiveLabels(rawLabels);
			let now = 0;

			for (let idx = 0, len = labels.length; idx < len; idx++) {
				const label = labels[idx]!;
				const isSelfApplied = scope.owner !== undefined && label.src === scope.owner.did;

				if (!isSelfApplied && preferences.labelers[label.src] === undefined) {
					continue;
				}

				if (label.exp !== undefined) {
					if (now === 0) {
						now = Date.now();
					}
					const expTs = Date.parse(label.exp);
					if (!Number.isNaN(expTs) && expTs <= now) {
						continue;
					}
				}

				const labelDef = lookupLabelDefinition(label, definitions);
				if (labelDef === undefined) {
					continue;
				}

				if (isSelfApplied && labelDef.flags & FLAG_NO_SELF) {
					continue;
				}

				const isUnauthedOnly = !!(labelDef.flags & FLAG_UNAUTHENTICATED_ONLY);
				if (isUnauthedOnly && viewerDid !== undefined) {
					continue;
				}

				const pref = resolveLabelPreference(labelDef, preferences, isSelfApplied ? undefined : label.src);
				if (pref === 'ignore') {
					continue;
				}

				const target: LabelTarget = scope.target === 'profile' && isUnauthedOnly ? 'account' : scope.target;
				const isAdultOnly = !!(labelDef.flags & FLAG_ADULT_ONLY);
				const isNoOverride = !!(labelDef.flags & FLAG_NO_OVERRIDE);

				let noOverrideReason: NoOverrideReason | false = false;
				if (isNoOverride) {
					noOverrideReason = 'forced';
				} else if (isAdultOnly && !preferences.adultContentEnabled) {
					noOverrideReason = 'adult';
				}

				const effects = computeLabelEffects({
					def: labelDef,
					target,
					shouldFilter: pref === 'hide' && !scope.isOwnSubject,
				});

				let priority: ModerationPriority;
				if (noOverrideReason) {
					priority = ModerationPriority.Forced;
				} else if (pref === 'hide') {
					priority = ModerationPriority.Hide;
				} else if (effects.profile?.cover === 'always' || effects.content?.cover === 'always') {
					priority = ModerationPriority.WarnHigh;
				} else if (effects.content?.cover === 'list' || effects.content?.media) {
					priority = ModerationPriority.WarnMedium;
				} else {
					priority = ModerationPriority.Inform;
				}

				sink({
					type: 'label',
					subject: label.uri,
					priority,
					source: isSelfApplied ? null : label.src,
					label,
					labelDef,
					target,
					pref,
					effects,
					noOverride: scope.isOwnSubject ? false : noOverrideReason,
					downgraded: false,
				});
			}
		},
	};
};

// #endregion

// #region helpers

const isCustomLabelValue = (value: string): boolean => {
	return CUSTOM_LABEL_RE.test(value);
};

/**
 * looks up the definition for a label, checking the labeler's custom definitions before built-ins
 *
 * `!`-prefixed system labels always resolve from {@link BUILTIN_LABELS}.
 *
 * @param label label to look up
 * @param definitions custom label definitions keyed by labeler DID
 * @returns matching definition, or undefined if unknown
 */
export const lookupLabelDefinition = (
	label: Pick<Label, 'src' | 'val'>,
	definitions?: { [D in Did]?: InterpretedLabelMapping },
): InterpretedLabelDefinition | undefined => {
	if (isCustomLabelValue(label.val)) {
		const srcDefs = definitions?.[label.src];
		if (srcDefs !== undefined && Object.hasOwn(srcDefs, label.val)) {
			return srcDefs[label.val];
		}
	}

	return Object.hasOwn(BUILTIN_LABELS, label.val) ? BUILTIN_LABELS[label.val] : undefined;
};

/**
 * resolves the effective preference for a label definition
 *
 * precedence: non-configurable default → adult-content gate → per-labeler override → global preference →
 * definition default.
 *
 * @param def label definition
 * @param preferences viewer's label preferences
 * @param labelerDid labeler DID for per-labeler overrides, omitted for self-applied labels
 * @returns effective label preference
 */
export const resolveLabelPreference = (
	def: InterpretedLabelDefinition,
	preferences: LabelPreferences,
	labelerDid?: Did,
): LabelPreference => {
	if (def.flags & FLAG_NO_CONFIGURABLE) {
		return def.defaultPref;
	}

	if (def.flags & FLAG_ADULT_ONLY && !preferences.adultContentEnabled) {
		return 'hide';
	}

	const labelerPrefs = labelerDid !== undefined ? preferences.labelers[labelerDid] : undefined;
	if (labelerPrefs !== undefined && Object.hasOwn(labelerPrefs, def.identifier)) {
		const pref = labelerPrefs[def.identifier];
		if (pref !== undefined) {
			return pref;
		}
	}

	const globalPrefs = preferences.global;
	if (globalPrefs !== undefined && Object.hasOwn(globalPrefs, def.identifier)) {
		const pref = globalPrefs[def.identifier];
		if (pref !== undefined) {
			return pref;
		}
	}

	return def.defaultPref;
};

const getPrimarySubtag = (lang: string): string => {
	const dash = lang.indexOf('-');
	return dash === -1 ? lang : lang.slice(0, dash);
};

/**
 * picks the localized strings of a label definition best matching the preferred languages
 *
 * falls back to primary language subtag matches, then the first defined locale.
 *
 * @example
 * 	if (cause.type === 'label') {
 * 		const copy = getLabelStrings(cause.labelDef, navigator.languages);
 * 	}
 *
 * @param def label definition
 * @param languages preferred BCP-47 language tags, most preferred first
 * @returns name and description, or undefined if the definition has no locales
 */
export const getLabelStrings = (
	def: InterpretedLabelDefinition,
	languages: readonly string[],
): { name: string; description: string } | undefined => {
	const locales = def.locales;
	if (locales.length === 0) {
		return undefined;
	}

	for (let idx = 0, len = languages.length; idx < len; idx++) {
		const lower = languages[idx]!.toLowerCase();
		const primary = getPrimarySubtag(lower);
		let primaryMatch: LabelLocale | undefined;

		for (let j = 0, jl = locales.length; j < jl; j++) {
			const locale = locales[j]!;
			const localeLower = locale.lang.toLowerCase();
			if (localeLower === lower) {
				return { name: locale.name, description: locale.description };
			}
			if (primaryMatch === undefined && getPrimarySubtag(localeLower) === primary) {
				primaryMatch = locale;
			}
		}

		if (primaryMatch !== undefined) {
			return { name: primaryMatch.name, description: primaryMatch.description };
		}
	}

	const fallback = locales[0]!;
	return { name: fallback.name, description: fallback.description };
};

// #endregion

// #region interpretation

const normalizeVisibility = (visibility: string | undefined): LabelPreference | undefined => {
	switch (visibility) {
		case 'hide': {
			return 'hide';
		}
		case 'warn': {
			return 'warn';
		}
		case 'ignore':
		case 'show': {
			return 'ignore';
		}
	}
};

/**
 * interprets a single custom label value definition
 *
 * sets {@link LabelFlags.NoSelf} and defaults `defaultPref` to `'warn'` when omitted or unrecognized.
 *
 * @param def raw label value definition
 * @returns interpreted label definition
 */
export const interpretLabelValueDefinition = (
	def: ComAtprotoLabelDefs.LabelValueDefinition,
): InterpretedLabelDefinition => {
	const defaultPref = normalizeVisibility(def.defaultSetting) ?? 'warn';
	let blur: BlurLevel = 'none';
	let severity: SeverityLevel = 'none';
	let flags: number = FLAG_NO_SELF;
	let knownBlur = true;

	switch (def.blurs) {
		case 'content': {
			blur = 'content';
			break;
		}
		case 'media': {
			blur = 'media';
			break;
		}
		case 'none': {
			blur = 'none';
			break;
		}
		default: {
			knownBlur = false;
		}
	}

	if (knownBlur) {
		switch (def.severity) {
			case 'alert': {
				severity = 'alert';
				break;
			}
			case 'inform': {
				severity = 'inform';
				break;
			}
		}
	}

	if (def.adultOnly) {
		flags |= FLAG_ADULT_ONLY;
	}

	const locales: LabelLocale[] = def.locales.map((locale) => ({
		lang: locale.lang,
		name: locale.name,
		description: locale.description,
	}));

	return {
		identifier: def.identifier,
		defaultPref,
		blur,
		severity,
		flags,
		locales,
	};
};

/**
 * interprets custom label definitions declared in a labeler's policies
 *
 * skips definitions with invalid identifiers or not listed in `policies.labelValues`.
 *
 * @param labeler detailed labeler view or service record
 * @returns interpreted label definitions keyed by identifier
 */
export const interpretLabelerDefinition = (
	labeler: Pick<AppBskyLabelerDefs.LabelerViewDetailed, 'policies'>,
): InterpretedLabelMapping => {
	const { labelValues, labelValueDefinitions } = labeler.policies;
	const mapping: InterpretedLabelMapping = {};

	if (!labelValueDefinitions?.length) {
		return mapping;
	}

	const allowed = new Set<string>(labelValues);

	for (const definition of labelValueDefinitions) {
		const identifier = definition.identifier;

		if (!isCustomLabelValue(identifier)) {
			continue;
		}
		if (!allowed.has(identifier)) {
			continue;
		}

		mapping[identifier] = interpretLabelValueDefinition(definition);
	}

	return mapping;
};

/**
 * interprets custom label definitions for multiple labelers, skipping non-detailed views
 *
 * @param labelers labeler views from `app.bsky.labeler.getServices`
 * @returns interpreted definitions keyed by labeler DID
 */
export const interpretLabelerDefinitions = (
	labelers: readonly (AppBskyLabelerDefs.LabelerView | AppBskyLabelerDefs.LabelerViewDetailed)[],
): Record<Did, InterpretedLabelMapping> => {
	const labelDefs: Record<Did, InterpretedLabelMapping> = {};

	for (const labeler of labelers) {
		if ('policies' in labeler) {
			labelDefs[labeler.creator.did] = interpretLabelerDefinition(labeler);
		}
	}

	return labelDefs;
};

/** options for {@link interpretLabelPreferences} */
export interface InterpretLabelPreferencesOptions {
	/** labelers that always apply regardless of viewer subscriptions */
	appLabelers: readonly Did[];
}

const LEGACY_LABEL_REMAP: Record<string, string> = {
	nsfw: 'porn',
	gore: 'graphic-media',
	suggestive: 'sexual',
};

/**
 * reads label preferences from `app.bsky.actor.getPreferences`
 *
 * subscribes `appLabelers` and every labeler in `labelersPref`, and remaps legacy global label names (`nsfw`,
 * `gore`, `suggestive`).
 *
 * @param preferences raw preferences array
 * @param options app labelers to always subscribe
 * @returns interpreted label preferences
 */
export const interpretLabelPreferences = (
	preferences: AppBskyActorDefs.Preferences,
	{ appLabelers }: InterpretLabelPreferencesOptions,
): LabelPreferences => {
	let adultContentEnabled = false;
	const global: Record<string, LabelPreference | undefined> = {};
	const labelers: { [D in Did]?: Record<string, LabelPreference | undefined> } = {};

	for (const did of appLabelers) {
		labelers[did] = {};
	}

	for (const pref of preferences) {
		switch (pref.$type) {
			case 'app.bsky.actor.defs#adultContentPref': {
				adultContentEnabled = pref.enabled ?? false;
				break;
			}
			case 'app.bsky.actor.defs#labelersPref': {
				for (const item of pref.labelers) {
					labelers[item.did] ??= {};
				}
				break;
			}
		}
	}

	const explicitGlobal = new Set<string>();

	for (const pref of preferences) {
		if (pref.$type !== 'app.bsky.actor.defs#contentLabelPref') {
			continue;
		}

		const visibility = normalizeVisibility(pref.visibility);
		if (visibility === undefined) {
			continue;
		}

		if (pref.labelerDid !== undefined) {
			const labelerPrefs = labelers[pref.labelerDid];
			if (labelerPrefs !== undefined) {
				labelerPrefs[pref.label] = visibility;
			}
			continue;
		}

		const remapped = Object.hasOwn(LEGACY_LABEL_REMAP, pref.label)
			? LEGACY_LABEL_REMAP[pref.label]
			: undefined;
		if (remapped !== undefined) {
			if (!explicitGlobal.has(remapped)) {
				global[remapped] = visibility;
			}
		} else {
			explicitGlobal.add(pref.label);
			global[pref.label] = visibility;
		}
	}

	return {
		adultContentEnabled,
		global,
		labelers,
	};
};

// #endregion
