import { expect } from 'vitest';

import {
	type Cover,
	type ModerationCause,
	type ModerationDecision,
	type NoOverrideReason,
	resolveContent,
	resolveProfile,
	shouldFilter,
} from '../index.ts';

export type CoverSummary = true | NoOverrideReason;
export type BodyCoverSummary =
	| 'list'
	| 'always'
	| `list:${NoOverrideReason}`
	| `always:${NoOverrideReason}`
	| { list: CoverSummary; view: CoverSummary };
export type BadgeSummary = 'alert' | 'inform' | 'alert+inform';

export interface ContentSurfaceSummary {
	filter?: true;
	cover?: BodyCoverSummary;
	media?: CoverSummary;
	badge?: BadgeSummary | { list?: BadgeSummary; view?: BadgeSummary };
}

export interface ProfileSurfaceSummary {
	filter?: true;
	cover?: BodyCoverSummary;
	media?: CoverSummary;
	text?: CoverSummary;
	badge?: BadgeSummary | { list?: BadgeSummary; view?: BadgeSummary };
}

export interface DecisionSummary {
	content?: ContentSurfaceSummary;
	profile?: ProfileSurfaceSummary;
}

const summarizeCover = (cover: Cover | null): CoverSummary | undefined => {
	if (cover === null) {
		return undefined;
	}
	return cover.noOverride || true;
};

const summarizeBodyCover = (
	listCover: Cover | null,
	viewCover: Cover | null,
): BodyCoverSummary | undefined => {
	if (viewCover !== null) {
		expect(listCover).not.toBeNull();
		if (listCover!.noOverride !== viewCover.noOverride) {
			return {
				list: listCover!.noOverride || true,
				view: viewCover.noOverride || true,
			};
		}
		return viewCover.noOverride ? `always:${viewCover.noOverride}` : 'always';
	}

	if (listCover !== null) {
		return listCover.noOverride ? `list:${listCover.noOverride}` : 'list';
	}

	return undefined;
};

const summarizeBadges = (alerts: ModerationCause[], informs: ModerationCause[]): BadgeSummary | undefined => {
	const hasAlert = alerts.length > 0;
	const hasInform = informs.length > 0;
	if (hasAlert && hasInform) {
		return 'alert+inform';
	}
	if (hasAlert) {
		return 'alert';
	}
	if (hasInform) {
		return 'inform';
	}
	return undefined;
};

const combineBadges = (
	listBadge: BadgeSummary | undefined,
	viewBadge: BadgeSummary | undefined,
): BadgeSummary | { list?: BadgeSummary; view?: BadgeSummary } | undefined => {
	if (listBadge === undefined && viewBadge === undefined) {
		return undefined;
	}
	if (listBadge === viewBadge) {
		return listBadge;
	}

	const result: { list?: BadgeSummary; view?: BadgeSummary } = {};
	if (listBadge !== undefined) {
		result.list = listBadge;
	}
	if (viewBadge !== undefined) {
		result.view = viewBadge;
	}
	return result;
};

/**
 * resolves both content and profile surfaces in list and view modes, asserts structural invariants, and
 * returns a compact plain-object summary for `expect(...).toEqual(...)`.
 */
export const summarizeDecision = (decision: ModerationDecision): DecisionSummary => {
	const cl = resolveContent(decision, 'list');
	const cv = resolveContent(decision, 'view');
	const pl = resolveProfile(decision, 'list');
	const pv = resolveProfile(decision, 'view');

	expect(shouldFilter(decision, 'content')).toBe(cl.filters.length > 0);
	expect(shouldFilter(decision, 'profile')).toBe(pl.filters.length > 0);

	expect(summarizeCover(cl.media)).toBe(summarizeCover(cv.media));
	expect(summarizeCover(pl.media)).toBe(summarizeCover(pv.media));
	expect(summarizeCover(pl.text)).toBe(summarizeCover(pv.text));

	const content: ContentSurfaceSummary = {};
	if (cl.filters.length > 0) {
		content.filter = true;
	}
	const contentCover = summarizeBodyCover(cl.cover, cv.cover);
	if (contentCover !== undefined) {
		content.cover = contentCover;
	}
	const contentMedia = summarizeCover(cv.media);
	if (contentMedia !== undefined) {
		content.media = contentMedia;
	}
	const contentBadge = combineBadges(
		summarizeBadges(cl.alerts, cl.informs),
		summarizeBadges(cv.alerts, cv.informs),
	);
	if (contentBadge !== undefined) {
		content.badge = contentBadge;
	}

	const profile: ProfileSurfaceSummary = {};
	if (pl.filters.length > 0) {
		profile.filter = true;
	}
	const profileCover = summarizeBodyCover(pl.cover, pv.cover);
	if (profileCover !== undefined) {
		profile.cover = profileCover;
	}
	const profileMedia = summarizeCover(pv.media);
	if (profileMedia !== undefined) {
		profile.media = profileMedia;
	}
	const profileText = summarizeCover(pv.text);
	if (profileText !== undefined) {
		profile.text = profileText;
	}
	const profileBadge = combineBadges(
		summarizeBadges(pl.alerts, pl.informs),
		summarizeBadges(pv.alerts, pv.informs),
	);
	if (profileBadge !== undefined) {
		profile.badge = profileBadge;
	}

	const summary: DecisionSummary = {};
	if (Object.keys(content).length > 0) {
		summary.content = content;
	}
	if (Object.keys(profile).length > 0) {
		summary.profile = profile;
	}
	return summary;
};
