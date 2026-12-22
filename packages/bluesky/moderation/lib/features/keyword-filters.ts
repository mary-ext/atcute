import {
	type AppBskyActorDefs,
	type AppBskyFeedPost,
	type AppBskyGraphStarterpack,
	type MediaEmbed,
	type RawMediaEmbed,
	type RecordEmbed,
	unwrapEmbed,
	unwrapMediaEmbed,
	unwrapRawMediaEmbed,
} from '@atcute/bluesky';
import type { GenericUri } from '@atcute/lexicons';

import {
	type AccountSubject,
	type ExternalViewSubject,
	type KeywordFilter,
	type ModerationFeature,
	ModerationPriority,
	type MutedKeywordModerationCause,
	type PostSubject,
	type SurfaceEffects,
} from '../types.ts';

// #region constants

/** bitmask flags controlling where and to whom a keyword filter applies */
export const KeywordFilterFlags = {
	/** match post text, alt text, embeds, and tags */
	ApplyContent: 1,
	/** match hashtags and outline tags */
	ApplyTopic: 2,
	/** skip accounts the viewer follows */
	NoFollowing: 4,
} as const;
export type KeywordFilterFlags = (typeof KeywordFilterFlags)[keyof typeof KeywordFilterFlags];

const KEYWORD_MUTE_EFFECTS: SurfaceEffects = {
	content: { filter: true, cover: 'always' },
};

const WORD_CHAR_RE = /^\w$/;
const WHITESPACE_RE = /\s+/g;
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;
const EMPTY_ARRAY: readonly string[] = [];

// #endregion

// #region pattern & interpretation

/** keyword entry for {@link createKeywordPattern} */
export interface KeywordMatch {
	/** keyword text */
	value: string;
	/** require word boundaries around ASCII word edges */
	whole: boolean;
}

const escapeRegExp = (str: string): string => {
	return str.replace(ESCAPE_RE, '\\$&');
};

/**
 * compiles one or more keyword matchers into a case-insensitive regular expression
 *
 * whitespace inside a keyword matches any whitespace run; empty inputs produce a never-matching pattern.
 *
 * @example
 * 	const pattern = createKeywordPattern([
 * 		{ value: 'spoiler', whole: true },
 * 		{ value: 'spoilers', whole: true },
 * 	]);
 *
 * @param matchers keyword matchers to compile
 * @returns compiled regular expression
 */
export const createKeywordPattern = (matchers: KeywordMatch | readonly KeywordMatch[]): RegExp => {
	const list = Array.isArray(matchers) ? matchers : [matchers];
	let re = '';

	for (let idx = 0, len = list.length; idx < len; idx++) {
		const match = list[idx]!;
		const whole = match.whole;
		const value = match.value.trim();

		if (value.length === 0) {
			continue;
		}

		if (re) {
			re += '|';
		}

		if (whole && WORD_CHAR_RE.test(value.at(0))) {
			re += '\\b';
		}

		re += escapeRegExp(value).replace(WHITESPACE_RE, '\\s+');

		if (whole && WORD_CHAR_RE.test(value.at(-1))) {
			re += '\\b';
		}
	}

	// an empty source compiles to a pattern that matches every string; never match instead
	return new RegExp(re || '(?!)', 'i');
};

/**
 * compiles a single Bluesky muted word preference into a {@link KeywordFilter}
 *
 * @param pref muted word preference
 * @returns compiled keyword filter
 */
export const interpretMutedWordPreference = (pref: AppBskyActorDefs.MutedWord): KeywordFilter => {
	const { actorTarget, expiresAt, targets } = pref;
	let flags = 0;

	if (targets.includes('content')) {
		flags |= KeywordFilterFlags.ApplyContent;
	}
	if (targets.includes('tag')) {
		flags |= KeywordFilterFlags.ApplyTopic;
	}
	if (actorTarget === 'exclude-following') {
		flags |= KeywordFilterFlags.NoFollowing;
	}

	let expiry: number | undefined;
	if (expiresAt !== undefined) {
		const ts = Date.parse(expiresAt);
		if (!Number.isNaN(ts)) {
			expiry = ts;
		}
	}

	return {
		id: pref.id,
		name: pref.value,
		expiresAt: expiry,
		pattern: createKeywordPattern({ value: pref.value, whole: true }),
		flags,
	};
};

/**
 * compiles a `mutedWordsPref` preference item into keyword filters
 *
 * @param pref muted words preference
 * @returns compiled keyword filters
 */
export const interpretMutedWordPreferences = (pref: AppBskyActorDefs.MutedWordsPref): KeywordFilter[] => {
	return pref.items.map((item) => interpretMutedWordPreference(item));
};

/**
 * reads and compiles muted words from `app.bsky.actor.getPreferences`
 *
 * @param preferences raw preferences array
 * @returns compiled keyword filters
 */
export const interpretKeywordFilters = (preferences: AppBskyActorDefs.Preferences): KeywordFilter[] => {
	for (const pref of preferences) {
		if (pref.$type === 'app.bsky.actor.defs#mutedWordsPref') {
			return interpretMutedWordPreferences(pref);
		}
	}

	return [];
};

// #endregion

// #region matching

/** input for {@link matchKeywordFilters} */
export interface KeywordInput {
	/** text to test against {@link KeywordFilterFlags.ApplyContent} filters */
	text: string;
	/** hashtags and outline tags */
	tags?: readonly string[];
	/** author, used to honor {@link KeywordFilterFlags.NoFollowing} */
	actor?: AccountSubject;
}

const matchKeywordFiltersAt = (
	filters: readonly KeywordFilter[],
	text: string,
	tags: readonly string[],
	isFollowing: boolean,
	now: number,
): KeywordFilter | null => {
	for (let i = 0, il = filters.length; i < il; i++) {
		const filter = filters[i]!;

		if (filter.expiresAt !== undefined && filter.expiresAt <= now) {
			continue;
		}

		if (isFollowing && filter.flags & KeywordFilterFlags.NoFollowing) {
			continue;
		}

		// a `content` filter applies to tags as well, not just `tag` filters
		if (tags.length > 0 && filter.flags & (KeywordFilterFlags.ApplyContent | KeywordFilterFlags.ApplyTopic)) {
			for (let j = 0, jl = tags.length; j < jl; j++) {
				if (filter.pattern.test(tags[j]!)) {
					return filter;
				}
			}
		}

		if (text.length > 0 && filter.flags & KeywordFilterFlags.ApplyContent) {
			if (filter.pattern.test(text)) {
				return filter;
			}
		}
	}

	return null;
};

/**
 * tests arbitrary text and tags against keyword filters outside of a post
 *
 * skips expired filters and honors {@link KeywordFilterFlags.NoFollowing} when `actor` is provided.
 *
 * @param filters compiled keyword filters
 * @param input text, tags, and optional author
 * @returns first matching filter, or null
 */
export const matchKeywordFilters = (
	filters: readonly KeywordFilter[],
	{ text, tags = EMPTY_ARRAY, actor }: KeywordInput,
): KeywordFilter | null => {
	return matchKeywordFiltersAt(filters, text, tags, Boolean(actor?.viewer?.following), Date.now());
};

// #endregion

// #region feature

const isPostRecord = (value: unknown): value is AppBskyFeedPost.Main => {
	return (
		value !== null &&
		typeof value === 'object' &&
		'$type' in value &&
		value.$type === 'app.bsky.feed.post' &&
		'text' in value &&
		typeof value.text === 'string'
	);
};

const isStarterPackRecord = (value: unknown): value is AppBskyGraphStarterpack.Main => {
	return (
		value !== null &&
		typeof value === 'object' &&
		'$type' in value &&
		value.$type === 'app.bsky.graph.starterpack' &&
		'name' in value &&
		typeof value.name === 'string'
	);
};

interface FilterSet {
	readonly filters: readonly KeywordFilter[];
	readonly hasContent: boolean;
}

interface CompiledKeywordFilters {
	readonly all: FilterSet;
	readonly following: FilterSet;
}

const buildFilterSet = (filters: readonly KeywordFilter[]): FilterSet => {
	return {
		filters,
		hasContent: filters.some((filter) => Boolean(filter.flags & KeywordFilterFlags.ApplyContent)),
	};
};

const selectFilterSet = (compiled: CompiledKeywordFilters, isFollowing: boolean): FilterSet => {
	return isFollowing ? compiled.following : compiled.all;
};

const createKeywordCause = (subject: GenericUri, source: KeywordFilter): MutedKeywordModerationCause => {
	return {
		type: 'muted-keyword',
		subject,
		priority: ModerationPriority.Mute,
		source,
		effects: KEYWORD_MUTE_EFFECTS,
		noOverride: false,
		downgraded: false,
	};
};

/** options for {@link withKeywordFilters} */
export interface WithKeywordFiltersOptions {
	/**
	 * also match the posts carried by reply, mention, quote, and subscribed post notifications; off by default
	 *
	 * notifications don't include hydrated embeds, so the contents of quoted records are not matched.
	 */
	notifications?: boolean;
}

/**
 * filters posts and external views whose text, tags, alt text, link cards, or embedded records match a
 * keyword filter
 *
 * skipped for viewer-owned subjects (`scope.isOwnSubject`).
 *
 * @param filters compiled keyword filters
 * @param options additional subjects to match
 * @returns keyword filter moderation feature
 */
export const withKeywordFilters = (
	filters: readonly KeywordFilter[],
	{ notifications = false }: WithKeywordFiltersOptions = {},
): ModerationFeature => {
	if (filters.length === 0) {
		return {};
	}

	const all = buildFilterSet(filters);
	const nonExcluded = filters.filter((filter) => !(filter.flags & KeywordFilterFlags.NoFollowing));
	const following = nonExcluded.length === filters.length ? all : buildFilterSet(nonExcluded);
	const compiled: CompiledKeywordFilters = { all, following };

	return {
		post(post, scope, sink) {
			if (scope.isOwnSubject) {
				return;
			}

			const match = checkPostKeywordFilters(post, compiled);
			if (match !== null) {
				sink(createKeywordCause(post.uri, match));
			}
		},
		externalView(view, scope, sink) {
			if (scope.isOwnSubject) {
				return;
			}

			const author = scope.post !== undefined ? scope.post.author : scope.owner;
			const set = selectFilterSet(compiled, Boolean(author?.viewer?.following));
			if (!set.hasContent) {
				return;
			}

			const now = Date.now();
			let match: KeywordFilter | null = null;
			// matching text the post was already checked for would cover the card again after revealing the post
			if (scope.post === undefined || !isPostCardText(scope.post, view)) {
				match = matchKeywordFiltersAt(
					set.filters,
					`${view.title} ${view.description}`,
					EMPTY_ARRAY,
					false,
					now,
				);
			}
			if (match === null && 'items' in view) {
				match = checkAltKeywordFilters(set.filters, view.items, now);
			}

			if (match !== null) {
				sink(createKeywordCause(view.uri, match));
			}
		},
		notification(notification, scope, sink) {
			if (!notifications || scope.isOwnSubject || !isPostRecord(notification.record)) {
				return;
			}

			const set = selectFilterSet(compiled, Boolean(notification.author.viewer?.following));
			const match = checkPostRecordKeywordFilters(set, notification.record, undefined, Date.now());
			if (match !== null) {
				sink(createKeywordCause(notification.uri, match));
			}
		},
	};
};

/** checks whether a view's title and description are the ones on the post's own link card */
const isPostCardText = (post: PostSubject, view: ExternalViewSubject): boolean => {
	const media = post.embed ? unwrapEmbed(post.embed).media : undefined;
	return (
		media?.$type === 'app.bsky.embed.external#view' &&
		media.external.title === view.title &&
		media.external.description === view.description
	);
};

const extractPostTags = (record: AppBskyFeedPost.Main): readonly string[] => {
	const baseTags = record.tags;
	const facets = record.facets;
	if (!facets?.length) {
		return baseTags ?? EMPTY_ARRAY;
	}

	let tags: string[] | undefined;

	for (let i = 0, il = facets.length; i < il; i++) {
		const features = facets[i]!.features;
		for (let j = 0, jl = features.length; j < jl; j++) {
			const feature = features[j]!;
			if (feature.$type === 'app.bsky.richtext.facet#tag') {
				(tags ??= baseTags ? baseTags.slice() : []).push(feature.tag);
			}
		}
	}

	return tags ?? baseTags ?? EMPTY_ARRAY;
};

const checkPostRecordKeywordFilters = (
	set: FilterSet,
	record: AppBskyFeedPost.Main,
	hydratedMedia: MediaEmbed | undefined,
	now: number,
): KeywordFilter | null => {
	if (set.filters.length === 0) {
		return null;
	}

	const match = matchKeywordFiltersAt(set.filters, record.text, extractPostTags(record), false, now);
	if (match !== null) {
		return match;
	}

	if (!set.hasContent) {
		return null;
	}

	const media = hydratedMedia ?? unwrapRawMediaEmbed(record.embed);
	if (media) {
		return checkMediaKeywordFilters(set.filters, media, now);
	}

	return null;
};

const checkPostKeywordFilters = (
	subject: PostSubject,
	compiled: CompiledKeywordFilters,
): KeywordFilter | null => {
	const now = Date.now();
	const unwrapped = subject.embed ? unwrapEmbed(subject.embed) : undefined;
	const authorSet = selectFilterSet(compiled, Boolean(subject.author.viewer?.following));

	if (isPostRecord(subject.record)) {
		const match = checkPostRecordKeywordFilters(authorSet, subject.record, unwrapped?.media, now);
		if (match !== null) {
			return match;
		}
	} else if (unwrapped?.media && authorSet.hasContent) {
		const match = checkMediaKeywordFilters(authorSet.filters, unwrapped.media, now);
		if (match !== null) {
			return match;
		}
	}

	if (unwrapped?.record) {
		return checkRecordEmbedKeywordFilters(compiled, unwrapped.record, now);
	}

	return null;
};

const checkAltKeywordFilters = (
	filters: readonly KeywordFilter[],
	items: readonly { alt?: unknown }[],
	now: number,
): KeywordFilter | null => {
	for (let i = 0, il = items.length; i < il; i++) {
		const alt = items[i]!.alt;
		if (typeof alt !== 'string' || !alt) {
			continue;
		}

		const match = matchKeywordFiltersAt(filters, alt, EMPTY_ARRAY, false, now);
		if (match !== null) {
			return match;
		}
	}

	return null;
};

const checkMediaKeywordFilters = (
	filters: readonly KeywordFilter[],
	media: MediaEmbed | RawMediaEmbed,
	now: number,
): KeywordFilter | null => {
	switch (media.$type) {
		case 'app.bsky.embed.external':
		case 'app.bsky.embed.external#view': {
			const external = media.external;
			return matchKeywordFiltersAt(
				filters,
				`${external.title} ${external.description}`,
				EMPTY_ARRAY,
				false,
				now,
			);
		}
		case 'app.bsky.embed.gallery':
		case 'app.bsky.embed.gallery#view': {
			return checkAltKeywordFilters(filters, media.items, now);
		}
		case 'app.bsky.embed.images':
		case 'app.bsky.embed.images#view': {
			return checkAltKeywordFilters(filters, media.images, now);
		}
		case 'app.bsky.embed.video':
		case 'app.bsky.embed.video#view': {
			if (media.alt) {
				return matchKeywordFiltersAt(filters, media.alt, EMPTY_ARRAY, false, now);
			}
			break;
		}
	}

	return null;
};

const checkRecordEmbedKeywordFilters = (
	compiled: CompiledKeywordFilters,
	link: RecordEmbed,
	now: number,
): KeywordFilter | null => {
	switch (link.$type) {
		case 'app.bsky.embed.record#viewRecord': {
			if (!isPostRecord(link.value)) {
				return null;
			}

			const set = selectFilterSet(compiled, Boolean(link.author.viewer?.following));
			return checkPostRecordKeywordFilters(set, link.value, unwrapMediaEmbed(link.embeds?.[0]), now);
		}
		case 'app.bsky.feed.defs#generatorView': {
			const set = selectFilterSet(compiled, Boolean(link.creator.viewer?.following));
			if (!set.hasContent) {
				return null;
			}
			return matchKeywordFiltersAt(
				set.filters,
				`${link.displayName} ${link.description ?? ''}`,
				EMPTY_ARRAY,
				false,
				now,
			);
		}
		case 'app.bsky.graph.defs#listView': {
			const set = selectFilterSet(compiled, Boolean(link.creator.viewer?.following));
			if (!set.hasContent) {
				return null;
			}
			return matchKeywordFiltersAt(
				set.filters,
				`${link.name} ${link.description ?? ''}`,
				EMPTY_ARRAY,
				false,
				now,
			);
		}
		case 'app.bsky.graph.defs#starterPackViewBasic': {
			if (!isStarterPackRecord(link.record)) {
				return null;
			}
			const set = selectFilterSet(compiled, Boolean(link.creator.viewer?.following));
			if (!set.hasContent) {
				return null;
			}
			return matchKeywordFiltersAt(
				set.filters,
				`${link.record.name} ${link.record.description ?? ''}`,
				EMPTY_ARRAY,
				false,
				now,
			);
		}
	}

	return null;
};

// #endregion
