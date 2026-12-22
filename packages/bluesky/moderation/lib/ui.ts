import type { DisplayMode, ModerationCause, ModerationDecision, NoOverrideReason } from './types.ts';

/** non-empty set of causes covering a UI surface */
export interface Cover {
	/** causes requiring the cover, sorted by priority */
	causes: [ModerationCause, ...ModerationCause[]];
	/** reason the cover cannot be revealed, or false if revealable */
	noOverride: NoOverrideReason | false;
}

/** resolved moderation state for directly viewed content */
export interface ContentViewModeration {
	/** cover for the content body, or null */
	cover: Cover | null;
	/** cover for embedded media, or null */
	media: Cover | null;
	/** alert badges, sorted by priority */
	alerts: ModerationCause[];
	/** informational badges, sorted by priority */
	informs: ModerationCause[];
}

/** resolved moderation state for content in a listing */
export interface ContentListModeration extends ContentViewModeration {
	/** causes omitting the content from lists, sorted by priority */
	filters: ModerationCause[];
}

/** resolved content moderation state */
export type ContentModeration = ContentListModeration | ContentViewModeration;

/** resolved moderation state for a directly viewed profile */
export interface ProfileViewModeration {
	/** cover for the profile page, or null */
	cover: Cover | null;
	/** cover for avatar and banner, or null */
	media: Cover | null;
	/** cover for display name and bio, or null */
	text: Cover | null;
	/** alert badges, sorted by priority */
	alerts: ModerationCause[];
	/** informational badges, sorted by priority */
	informs: ModerationCause[];
}

/** resolved moderation state for a profile in a listing */
export interface ProfileListModeration extends ProfileViewModeration {
	/** causes omitting the profile from lists, sorted by priority */
	filters: ModerationCause[];
}

/** resolved profile moderation state */
export type ProfileModeration = ProfileListModeration | ProfileViewModeration;

const NO_OVERRIDE_RANK: Record<NoOverrideReason, number> = {
	forced: 3,
	blocked: 2,
	adult: 1,
};

const mergeNoOverride = (
	a: NoOverrideReason | false,
	b: NoOverrideReason | false,
): NoOverrideReason | false => {
	if (!a) {
		return b;
	}
	if (!b) {
		return a;
	}

	return NO_OVERRIDE_RANK[a] >= NO_OVERRIDE_RANK[b] ? a : b;
};

const sortCauses = (causes: ModerationCause[]): ModerationCause[] => {
	if (causes.length > 1) {
		causes.sort((a, b) => a.priority - b.priority);
	}

	return causes;
};

const toCover = (
	causes: ModerationCause[] | undefined,
	noOverride: NoOverrideReason | false,
): Cover | null => {
	if (causes === undefined || causes.length === 0) {
		return null;
	}

	sortCauses(causes);
	return {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- length > 0 checked above
		causes: causes as [ModerationCause, ...ModerationCause[]],
		noOverride,
	};
};

function resolveSurface(decision: ModerationDecision, surface: 'content', isList: boolean): ContentModeration;
function resolveSurface(decision: ModerationDecision, surface: 'profile', isList: boolean): ProfileModeration;
function resolveSurface(
	decision: ModerationDecision,
	surface: 'content' | 'profile',
	isList: boolean,
): ContentModeration | ProfileModeration {
	const isProfile = surface === 'profile';

	const filters: ModerationCause[] | undefined = isList ? [] : undefined;
	const alerts: ModerationCause[] = [];
	const informs: ModerationCause[] = [];

	let coverCauses: ModerationCause[] | undefined;
	let mediaCauses: ModerationCause[] | undefined;
	let textCauses: ModerationCause[] | undefined;

	let coverNoOverride: NoOverrideReason | false = false;
	let mediaNoOverride: NoOverrideReason | false = false;
	let textNoOverride: NoOverrideReason | false = false;

	for (let idx = 0, len = decision.length; idx < len; idx++) {
		const cause = decision[idx]!;
		const effects = isProfile ? cause.effects.profile : cause.effects.content;
		if (effects === undefined) {
			continue;
		}

		if (filters !== undefined && effects.filter) {
			filters.push(cause);
		}

		if (cause.downgraded) {
			continue;
		}

		if (effects.cover === 'always' || (isList && effects.cover === 'list')) {
			coverNoOverride = mergeNoOverride(coverNoOverride, cause.noOverride);
			(coverCauses ??= []).push(cause);
		}

		if (effects.media) {
			mediaNoOverride = mergeNoOverride(mediaNoOverride, cause.noOverride);
			(mediaCauses ??= []).push(cause);
		}

		if (isProfile && 'text' in effects && effects.text) {
			textNoOverride = mergeNoOverride(textNoOverride, cause.noOverride);
			(textCauses ??= []).push(cause);
		}

		const badge = isList ? effects.badge?.list : effects.badge?.view;
		if (badge === 'alert') {
			alerts.push(cause);
		} else if (badge === 'inform') {
			informs.push(cause);
		}
	}

	const cover = toCover(coverCauses, coverNoOverride);
	const media = toCover(mediaCauses, mediaNoOverride);
	const sortedAlerts = sortCauses(alerts);
	const sortedInforms = sortCauses(informs);

	if (isProfile) {
		const text = toCover(textCauses, textNoOverride);
		if (filters !== undefined) {
			return {
				cover,
				media,
				text,
				alerts: sortedAlerts,
				informs: sortedInforms,
				filters: sortCauses(filters),
			};
		}
		return { cover, media, text, alerts: sortedAlerts, informs: sortedInforms };
	}

	if (filters !== undefined) {
		return {
			cover,
			media,
			alerts: sortedAlerts,
			informs: sortedInforms,
			filters: sortCauses(filters),
		};
	}

	return { cover, media, alerts: sortedAlerts, informs: sortedInforms };
}

/**
 * resolves a decision for a content surface
 *
 * @example
 * 	const ui = resolveContent(moderatePost(post, ctx), 'list');
 * 	if (ui.filters.length > 0) {
 * 		// omit from feed
 * 	}
 * 	if (ui.cover) {
 * 		// render content warning cover
 * 	}
 *
 * @param decision causes to resolve
 * @param mode `'list'` for feeds and listings, `'view'` for direct views
 * @returns resolved content moderation state
 */
export function resolveContent(decision: ModerationDecision, mode: 'list'): ContentListModeration;
export function resolveContent(decision: ModerationDecision, mode: 'view'): ContentViewModeration;
export function resolveContent(decision: ModerationDecision, mode: DisplayMode): ContentModeration;
export function resolveContent(decision: ModerationDecision, mode: DisplayMode): ContentModeration {
	return resolveSurface(decision, 'content', mode === 'list');
}

/**
 * resolves a decision for a profile surface
 *
 * @param decision causes to resolve
 * @param mode `'list'` for profile listings, `'view'` for profile pages
 * @returns resolved profile moderation state
 */
export function resolveProfile(decision: ModerationDecision, mode: 'list'): ProfileListModeration;
export function resolveProfile(decision: ModerationDecision, mode: 'view'): ProfileViewModeration;
export function resolveProfile(decision: ModerationDecision, mode: DisplayMode): ProfileModeration;
export function resolveProfile(decision: ModerationDecision, mode: DisplayMode): ProfileModeration {
	return resolveSurface(decision, 'profile', mode === 'list');
}

/**
 * checks whether a decision filters the subject out of lists without allocating
 *
 * @param decision causes to check
 * @param surface `'content'` for content lists, `'profile'` for profile lists
 * @returns whether any cause filters the subject
 */
export const shouldFilter = (decision: ModerationDecision, surface: 'content' | 'profile'): boolean => {
	for (let idx = 0, len = decision.length; idx < len; idx++) {
		if (decision[idx]!.effects[surface]?.filter) {
			return true;
		}
	}

	return false;
};

const getBuiltinCauseKey = (cause: ModerationCause): string | undefined => {
	switch (cause.type) {
		case 'label': {
			return `label\0${cause.label.src}\0${cause.label.val}\0${cause.label.uri}\0${cause.target}`;
		}
		case 'blocking': {
			return `blocking\0${cause.subject}\0${cause.source?.uri ?? ''}`;
		}
		case 'blocked-by': {
			return `blocked-by\0${cause.subject}`;
		}
		case 'muted': {
			const listUri = cause.source.type === 'list' ? cause.source.list.uri : '';
			return `muted\0${cause.subject}\0${cause.source.type}\0${listUri}`;
		}
		case 'muted-keyword': {
			return `muted-keyword\0${cause.subject}\0${cause.source.id ?? cause.source.pattern.source}`;
		}
		case 'hidden': {
			return `hidden\0${cause.subject}`;
		}
		default: {
			return undefined;
		}
	}
};

/**
 * returns a stable identity key for a moderation cause
 *
 * useful for deduplicating causes across merged decisions; use {@link getBadgeKey} for badges. custom causes
 * fall back to their `type` and `subject`.
 *
 * @param cause cause to key
 * @returns stable key string
 */
export const getCauseKey = (cause: ModerationCause): string => {
	return getBuiltinCauseKey(cause) ?? `${cause.type}\0${cause.subject ?? ''}`;
};

/**
 * returns a key shared by causes whose badges read the same
 *
 * unlike {@link getCauseKey}, the same label from the same labeler on different subjects (such as an account
 * and its profile record) shares a key. other causes use their `getCauseKey()`.
 *
 * @param cause cause to key
 * @returns badge key string
 */
export const getBadgeKey = (cause: ModerationCause): string => {
	if (cause.type === 'label') {
		return `label\0${cause.label.src}\0${cause.label.val}`;
	}

	return getCauseKey(cause);
};

/**
 * returns a stable key for a cover's causes and override state
 *
 * useful for resetting client-side reveal state when the underlying decision changes.
 *
 * @param cover cover to key
 * @returns stable key string
 */
export const getCoverKey = (cover: Cover): string => {
	let key = cover.noOverride ? `${cover.noOverride}|` : '|';

	for (let idx = 0, len = cover.causes.length; idx < len; idx++) {
		if (idx > 0) {
			key += '\x1f';
		}
		key += getCauseKey(cover.causes[idx]!);
	}

	return key;
};

/**
 * combines multiple covers into one
 *
 * deduplicates equivalent built-in causes (and shared custom cause references), sorts by priority, and keeps
 * the strictest `noOverride` reason (`'forced' > 'blocked' > 'adult'`).
 *
 * @example
 * 	const postUi = resolveContent(moderatePost(post, ctx), 'view');
 * 	const extUi = resolveContent(moderateExternalView(embed.external, ctx, { post }), 'view');
 * 	const cardCover = mergeCovers(postUi.media, extUi.cover, extUi.media);
 *
 * @param covers covers to merge; falsy values are skipped
 * @returns merged cover, or null when no causes apply
 */
export const mergeCovers = (...covers: (Cover | false | null | undefined)[]): Cover | null => {
	let result: ModerationCause[] | undefined;
	let seenKeys: Set<string> | undefined;
	let seenRefs: Set<ModerationCause> | undefined;
	let noOverride: NoOverrideReason | false = false;

	for (let idx = 0, len = covers.length; idx < len; idx++) {
		const cover = covers[idx];
		if (!cover) {
			continue;
		}

		noOverride = mergeNoOverride(noOverride, cover.noOverride);

		for (let j = 0, jl = cover.causes.length; j < jl; j++) {
			const cause = cover.causes[j]!;
			const key = getBuiltinCauseKey(cause);
			if (key !== undefined) {
				if (seenKeys?.has(key)) {
					continue;
				}
				(seenKeys ??= new Set()).add(key);
			} else {
				if (seenRefs?.has(cause)) {
					continue;
				}
				(seenRefs ??= new Set()).add(cause);
			}

			(result ??= []).push(cause);
		}
	}

	return toCover(result, noOverride);
};

/**
 * checks whether a subject is completely hidden (filtered, or covered with `noOverride`)
 *
 * @param moderation resolved content or profile moderation state
 * @returns whether the subject is hidden
 */
export const isHidden = (moderation: ContentModeration | ProfileModeration): boolean => {
	return ('filters' in moderation && moderation.filters.length > 0) || Boolean(moderation.cover?.noOverride);
};
