import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import { createLabelContext, labelDefinition } from './_test-util/context.ts';
import * as m from './_test-util/mock.ts';
import {
	KeywordFilterFlags,
	type ModerationCause,
	type ModerationCauseBase,
	ModerationPriority,
	createKeywordPattern,
	createModerationContext,
	getBadgeKey,
	getCauseKey,
	getCoverKey,
	isHidden,
	mergeCovers,
	moderateExternalView,
	moderatePost,
	moderateProfile,
	resolveContent,
	resolveProfile,
	shouldFilter,
	withHiddenPosts,
	withKeywordFilters,
	withLabels,
	withRelationships,
	withTemporaryMutes,
} from './index.ts';

interface CustomNoteCause extends ModerationCauseBase {
	type: 'test-custom-note';
	note: string;
}

declare module './index.ts' {
	interface ModerationCauseRegistry {
		'test-custom-note': CustomNoteCause;
	}
}

const LABELER: Did = m.FAKE_LABELER_DID;
const ALICE: Did = 'did:web:alice.test';
const BOB: Did = 'did:web:bob.test';

const makeCustomNote = (overrides: Partial<CustomNoteCause> = {}): CustomNoteCause => ({
	type: 'test-custom-note',
	subject: `at://${BOB}/app.bsky.feed.post/fake`,
	priority: ModerationPriority.Inform,
	effects: { content: { cover: 'always' } },
	noOverride: false,
	downgraded: false,
	note: 'custom',
	...overrides,
});

const makeContext = ({ adultContentEnabled = true }: { adultContentEnabled?: boolean } = {}) => {
	return createLabelContext({
		preferences: { adultContentEnabled },
		definitions: [
			labelDefinition('nsfw-text', { severity: 'none', adultOnly: true }),
			labelDefinition('high-alert', { blurs: 'none', severity: 'alert' }),
			labelDefinition('low-inform', { blurs: 'none', severity: 'inform' }),
		],
	});
};

const POST_URI: ResourceUri = `at://${BOB}/app.bsky.feed.post/fake`;

const bob = m.profileView({ handle: 'bob.test' });
const mutedBob = m.profileView({ handle: 'bob.test', viewer: m.actorViewerState({ muted: true }) });
const blockedBob = m.profileView({
	handle: 'bob.test',
	viewer: m.actorViewerState({ blocking: `at://${ALICE}/app.bsky.graph.block/1` }),
});

const labeledPost = (author: ReturnType<typeof m.profileView>, ...labels: string[]) => {
	return m.postView({
		uri: POST_URI,
		record: m.post({ text: 'hi' }),
		author,
		labels: labels.map((val) => m.label({ val, uri: POST_URI })),
	});
};

const adultDisabledCover = (post: ReturnType<typeof labeledPost>) => {
	return resolveContent(moderatePost(post, makeContext({ adultContentEnabled: false })), 'view').cover!;
};

const pornCover = (adultContentEnabled: boolean) => {
	return resolveContent(moderatePost(labeledPost(bob, 'porn'), makeContext({ adultContentEnabled })), 'view')
		.media!;
};

describe('resolveContent and resolveProfile', () => {
	it('includes filters only in list mode and omits them in view mode', () => {
		const decision = moderatePost(labeledPost(mutedBob), makeContext());

		const cl = resolveContent(decision, 'list');
		const cv = resolveContent(decision, 'view');
		const pl = resolveProfile(decision, 'list');
		const pv = resolveProfile(decision, 'view');

		expect(cl.filters).toHaveLength(1);
		expect('filters' in cv).toBe(false);
		expect(pl.filters).toHaveLength(1);
		expect('filters' in pv).toBe(false);
	});

	it('sorts filters, covers, media, text, alerts, and informs by ascending priority', () => {
		const surface = {
			filter: true,
			cover: 'always',
			media: true,
			badge: { list: 'alert', view: 'inform' },
		} as const;
		const effects = { content: surface, profile: { ...surface, text: true } };

		const decision: ModerationCause[] = [
			makeCustomNote({ priority: ModerationPriority.Inform, effects }),
			makeCustomNote({ priority: ModerationPriority.Forced, effects, noOverride: 'forced' }),
			makeCustomNote({ priority: ModerationPriority.Blocking, effects, noOverride: 'blocked' }),
		];

		const expectedOrder = [ModerationPriority.Forced, ModerationPriority.Blocking, ModerationPriority.Inform];

		const cl = resolveContent(decision, 'list');
		const cv = resolveContent(decision, 'view');
		expect(cl.filters.map((c) => c.priority)).toEqual(expectedOrder);
		expect(cl.cover!.causes.map((c) => c.priority)).toEqual(expectedOrder);
		expect(cl.cover!.noOverride).toBe('forced');
		expect(cl.media!.causes.map((c) => c.priority)).toEqual(expectedOrder);
		expect(cl.media!.noOverride).toBe('forced');
		expect(cl.alerts.map((c) => c.priority)).toEqual(expectedOrder);
		expect(cv.informs.map((c) => c.priority)).toEqual(expectedOrder);

		const pl = resolveProfile(decision, 'list');
		const pv = resolveProfile(decision, 'view');
		expect(pl.filters.map((c) => c.priority)).toEqual(expectedOrder);
		expect(pl.cover!.causes.map((c) => c.priority)).toEqual(expectedOrder);
		expect(pl.media!.causes.map((c) => c.priority)).toEqual(expectedOrder);
		expect(pl.text!.causes.map((c) => c.priority)).toEqual(expectedOrder);
		expect(pl.text!.noOverride).toBe('forced');
		expect(pl.alerts.map((c) => c.priority)).toEqual(expectedOrder);
		expect(pv.informs.map((c) => c.priority)).toEqual(expectedOrder);
	});

	it('resolves list-only covers and divergent list vs view noOverride on profiles', () => {
		const ctx = makeContext();
		const bob = m.profileView({
			handle: 'bob.test',
			labels: [m.label({ val: '!warn', uri: BOB })],
			viewer: m.actorViewerState({ blocking: `at://${ALICE}/app.bsky.graph.block/1` }),
		});

		const decision = moderateProfile(bob, ctx);
		const pl = resolveProfile(decision, 'list');
		const pv = resolveProfile(decision, 'view');

		// in list mode, blocking (cover: 'list', noOverride: 'blocked') combines with !warn (cover: 'always', false)
		expect(pl.cover!.noOverride).toBe('blocked');
		expect(pl.cover!.causes.map((c) => c.type)).toEqual(['blocking', 'label']);

		// in view mode, only !warn covers the profile screen, so it is revealable
		expect(pv.cover!.noOverride).toBe(false);
		expect(pv.cover!.causes.map((c) => c.type)).toEqual(['label']);
		expect(pv.alerts.map((c) => c.type)).toEqual(['blocking']);
	});

	it('collects alerts and informs simultaneously on the same surface', () => {
		const post = labeledPost(bob, 'high-alert', 'low-inform');

		const cv = resolveContent(moderatePost(post, makeContext()), 'view');
		expect(cv.alerts).toHaveLength(1);
		expect(cv.informs).toHaveLength(1);
	});

	it('ignores causes that have no effects on the queried surface', () => {
		const ctx = makeContext();
		const bob = m.profileView({
			handle: 'bob.test',
			labels: [m.label({ val: '!hide', uri: `at://${BOB}/app.bsky.actor.profile/self` })],
		});

		const decision = moderateProfile(bob, ctx);
		const cl = resolveContent(decision, 'list');
		expect(cl).toEqual({ cover: null, media: null, alerts: [], informs: [], filters: [] });

		const pl = resolveProfile(decision, 'list');
		expect(pl.media!.noOverride).toBe('forced');
		expect(pl.text!.noOverride).toBe('forced');
	});
});

describe('shouldFilter and isHidden', () => {
	it('checks filtering per surface', () => {
		// adult content being disabled hides it on the post, but not on its author
		const decision = moderatePost(labeledPost(bob, 'porn'), makeContext({ adultContentEnabled: false }));

		expect(shouldFilter(decision, 'content')).toBe(true);
		expect(shouldFilter(decision, 'profile')).toBe(false);

		expect(shouldFilter([], 'content')).toBe(false);
		expect(shouldFilter([], 'profile')).toBe(false);
	});

	it.each<[label: string, reason: string, list: boolean, view: boolean]>([
		['!warn', 'the cover can be revealed', false, false],
		['!hide', 'the cover cannot be revealed', true, true],
		['porn', 'it is filtered from lists, and only covers media in views', true, false],
	])('resolves whether a post labeled %s is hidden, as %s', (label, _reason, list, view) => {
		const decision = moderatePost(labeledPost(bob, label), makeContext({ adultContentEnabled: false }));

		expect(isHidden(resolveContent(decision, 'list'))).toBe(list);
		expect(isHidden(resolveContent(decision, 'view'))).toBe(view);
	});

	it('hides blocked profiles only from lists', () => {
		const decision = moderateProfile(blockedBob, makeContext());

		expect(isHidden(resolveProfile(decision, 'list'))).toBe(true);
		expect(isHidden(resolveProfile(decision, 'view'))).toBe(false);
	});
});

describe('mergeCovers, getCauseKey, getBadgeKey, and getCoverKey', () => {
	it('skips falsy entries, returns null when empty, and sorts merged causes by priority', () => {
		expect(mergeCovers()).toBeNull();
		expect(mergeCovers(null, undefined, false)).toBeNull();

		const view = resolveContent(moderatePost(labeledPost(bob, 'porn', '!warn'), makeContext()), 'view');
		// pass lower-priority media cover before higher-priority body cover
		const merged = mergeCovers(false, view.media, undefined, view.cover, null)!;

		expect(merged.noOverride).toBe(false);
		expect(merged.causes.map((c) => c.priority)).toEqual([
			ModerationPriority.WarnHigh,
			ModerationPriority.WarnMedium,
		]);
	});

	it('deduplicates equivalent built-in causes across separate moderate* calls', () => {
		const external = m.externalEmbedView({
			title: 'link',
			associatedRefs: [m.strongRef({ uri: POST_URI })],
			associatedProfiles: [blockedBob],
			labels: [m.label({ val: 'porn', uri: POST_URI })],
		}).external;

		const ctx = makeContext();
		const postView = resolveContent(moderatePost(labeledPost(blockedBob, 'porn'), ctx), 'view');
		const extView = resolveContent(moderateExternalView(external, ctx), 'view');

		const merged = mergeCovers(postView.cover, postView.media, extView.cover, extView.media)!;
		expect(merged.causes).toHaveLength(2);
		expect(merged.causes.map((c) => c.type)).toEqual(['blocking', 'label']);
		expect(merged.noOverride).toBe('blocked');
	});

	it('deduplicates custom causes by object reference while preserving distinct instances', () => {
		const shared = makeCustomNote({ note: 'a' });
		const distinct = makeCustomNote({ note: 'b' });

		const merged = mergeCovers(
			{ causes: [shared], noOverride: false },
			{ causes: [shared, distinct], noOverride: false },
		)!;

		expect(merged.causes).toHaveLength(2);
		expect(merged.causes[0]).toBe(shared);
		expect(merged.causes[1]).toBe(distinct);
	});

	it('enforces forced > blocked > adult precedence on noOverride regardless of argument order', () => {
		const adultOnly = adultDisabledCover(labeledPost(bob, 'nsfw-text'));
		const blocked = adultDisabledCover(labeledPost(blockedBob));
		const forced = adultDisabledCover(labeledPost(bob, '!hide'));

		expect(adultOnly.noOverride).toBe('adult');
		expect(blocked.noOverride).toBe('blocked');
		expect(forced.noOverride).toBe('forced');

		expect(mergeCovers(adultOnly, blocked)!.noOverride).toBe('blocked');
		expect(mergeCovers(blocked, adultOnly)!.noOverride).toBe('blocked');
		expect(mergeCovers(blocked, forced)!.noOverride).toBe('forced');
		expect(mergeCovers(forced, blocked)!.noOverride).toBe('forced');
		expect(mergeCovers(adultOnly, forced)!.noOverride).toBe('forced');
		expect(mergeCovers(forced, adultOnly)!.noOverride).toBe('forced');
		expect(mergeCovers(adultOnly, blocked, forced)!.noOverride).toBe('forced');
	});

	it('produces deterministic cover keys that change when causes or noOverride change', () => {
		const off1 = pornCover(false);
		const off2 = pornCover(false);
		const on = pornCover(true);

		expect(getCoverKey(off1)).toBe(getCoverKey(off2));
		expect(getCoverKey(off1)).not.toBe(getCoverKey(on));
	});

	it('produces distinct, stable per-cause keys across all built-in and custom cause types', () => {
		const listA = m.listViewBasic({ name: 'List A', uri: `at://${ALICE}/app.bsky.graph.list/a` });
		const listB = m.listViewBasic({ name: 'List B', uri: `at://${ALICE}/app.bsky.graph.list/b` });

		const bob = m.profileView({
			handle: 'bob.test',
			labels: [
				m.label({ val: '!warn', uri: BOB }),
				m.label({ val: '!warn', uri: `at://${BOB}/app.bsky.actor.profile/self` }),
			],
			viewer: m.actorViewerState({
				muted: true,
				mutedByList: listA,
				blocking: `at://${ALICE}/app.bsky.graph.block/1`,
				blockingByList: listB,
				blockedBy: true,
			}),
		});
		const post = m.postView({
			uri: POST_URI,
			record: m.post({ text: 'spoilers ahead' }),
			author: bob,
			labels: [m.label({ val: '!warn', uri: POST_URI })],
		});

		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [
				withLabels({ preferences: { adultContentEnabled: true, labelers: { [LABELER]: {} } } }),
				withRelationships(),
				withTemporaryMutes([BOB]),
				withHiddenPosts([POST_URI]),
				withKeywordFilters([
					{
						id: 'kw-1',
						pattern: createKeywordPattern({ value: 'spoilers', whole: true }),
						flags: KeywordFilterFlags.ApplyContent,
					},
				]),
			],
		});

		const decision1 = moderatePost(post, ctx);
		const decision2 = moderatePost(post, ctx);
		const keys1 = decision1.map(getCauseKey);
		const keys2 = decision2.map(getCauseKey);

		expect(keys1).toEqual(keys2);
		// post label, hidden, keyword, list mute, list block, blocked-by, temporary mute, account label, profile label
		expect(keys1).toHaveLength(9);
		expect(new Set(keys1).size).toBe(9);

		// keyword filter without id falls back to pattern source, distinct from a different pattern
		const kwNoIdA: ModerationCause = {
			type: 'muted-keyword',
			subject: POST_URI,
			priority: ModerationPriority.Mute,
			source: {
				pattern: createKeywordPattern({ value: 'alpha', whole: true }),
				flags: KeywordFilterFlags.ApplyContent,
			},
			effects: {},
			noOverride: false,
			downgraded: false,
		};
		const kwNoIdB: ModerationCause = {
			...kwNoIdA,
			source: {
				pattern: createKeywordPattern({ value: 'beta', whole: true }),
				flags: KeywordFilterFlags.ApplyContent,
			},
		};
		expect(getCauseKey(kwNoIdA)).not.toBe(getCauseKey(kwNoIdB));

		// direct block vs list block have distinct keys
		const directBlock: ModerationCause = {
			type: 'blocking',
			subject: BOB,
			priority: ModerationPriority.Blocking,
			source: null,
			effects: {},
			noOverride: 'blocked',
			downgraded: false,
		};
		const listBlock: ModerationCause = { ...directBlock, source: listA };
		expect(getCauseKey(directBlock)).not.toBe(getCauseKey(listBlock));

		// custom causes with and without subject
		const customWithSubject = makeCustomNote({ subject: POST_URI });
		const customWithoutSubject = makeCustomNote({ subject: undefined });
		expect(getCauseKey(customWithSubject)).not.toBe(getCauseKey(customWithoutSubject));
	});

	it('shares badge keys between equal labels on different subjects only', () => {
		const profileUri: ResourceUri = `at://${BOB}/app.bsky.actor.profile/self`;
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
			labels: [
				m.label({ val: 'porn', uri: BOB }),
				m.label({ val: 'porn', uri: profileUri }),
				m.label({ val: 'porn', uri: BOB, src: BOB }),
			],
		});
		const decision = moderateProfile(bob, makeContext());
		const labels = decision.filter((cause) => cause.type === 'label');
		const [account, selfApplied, profile] = labels;

		expect(labels.map((cause) => [cause.target, cause.source])).toEqual([
			['account', LABELER],
			['account', null],
			['profile', LABELER],
		]);
		expect(getBadgeKey(account!)).toBe(getBadgeKey(profile!));
		expect(getCauseKey(account!)).not.toBe(getCauseKey(profile!));
		expect(getBadgeKey(account!)).not.toBe(getBadgeKey(selfApplied!));

		const muted = decision.find((cause) => cause.type === 'muted')!;
		expect(getBadgeKey(muted)).toBe(getCauseKey(muted));
	});
});
