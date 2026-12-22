import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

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
	interpretLabelValueDefinition,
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

const makeContext = (adultContentEnabled = true) => {
	const adultContentDef = interpretLabelValueDefinition({
		identifier: 'nsfw-text',
		blurs: 'content',
		severity: 'none',
		adultOnly: true,
		locales: [],
	});
	const alertInfoDef = interpretLabelValueDefinition({
		identifier: 'high-alert',
		blurs: 'none',
		severity: 'alert',
		defaultSetting: 'warn',
		locales: [],
	});
	const informInfoDef = interpretLabelValueDefinition({
		identifier: 'low-inform',
		blurs: 'none',
		severity: 'inform',
		defaultSetting: 'warn',
		locales: [],
	});

	return createModerationContext({
		viewerDid: ALICE,
		features: [
			withLabels({
				preferences: {
					adultContentEnabled,
					labelers: { [LABELER]: {} },
				},
				definitions: {
					[LABELER]: {
						'nsfw-text': adultContentDef,
						'high-alert': alertInfoDef,
						'low-inform': informInfoDef,
					},
				},
			}),
			withRelationships(),
		],
	});
};

describe('resolveContent and resolveProfile', () => {
	it('includes filters only in list mode and omits them in view mode', () => {
		const ctx = makeContext(true);
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const decision = moderatePost(m.postView({ record: m.post({ text: 'hi' }), author: bob }), ctx);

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
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
		const decision: ModerationCause[] = [
			makeCustomNote({
				priority: ModerationPriority.Inform,
				effects: {
					content: {
						filter: true,
						cover: 'always',
						media: true,
						badge: { list: 'alert', view: 'inform' },
					},
					profile: {
						filter: true,
						cover: 'always',
						media: true,
						text: true,
						badge: { list: 'alert', view: 'inform' },
					},
				},
				note: 'low',
			}),
			makeCustomNote({
				priority: ModerationPriority.Forced,
				effects: {
					content: {
						filter: true,
						cover: 'always',
						media: true,
						badge: { list: 'alert', view: 'inform' },
					},
					profile: {
						filter: true,
						cover: 'always',
						media: true,
						text: true,
						badge: { list: 'alert', view: 'inform' },
					},
				},
				noOverride: 'forced',
				note: 'high',
			}),
			makeCustomNote({
				priority: ModerationPriority.Blocking,
				subject: postUri,
				effects: {
					content: {
						filter: true,
						cover: 'always',
						media: true,
						badge: { list: 'alert', view: 'inform' },
					},
					profile: {
						filter: true,
						cover: 'always',
						media: true,
						text: true,
						badge: { list: 'alert', view: 'inform' },
					},
				},
				noOverride: 'blocked',
				note: 'mid',
			}),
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
		const ctx = makeContext(true);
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
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
		const post = m.postView({
			uri: postUri,
			record: m.post({ text: 'hi' }),
			author: m.profileView({ handle: 'bob.test' }),
			labels: [m.label({ val: 'high-alert', uri: postUri }), m.label({ val: 'low-inform', uri: postUri })],
		});

		const cv = resolveContent(moderatePost(post, makeContext(true)), 'view');
		expect(cv.alerts).toHaveLength(1);
		expect(cv.informs).toHaveLength(1);
	});

	it('ignores causes that have no effects on the queried surface', () => {
		const ctx = makeContext(true);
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
	it('checks filtering per surface without requiring non-downgraded causes', () => {
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'hide' },
						labelers: { [LABELER]: {} },
					},
				}),
				withRelationships(),
			],
		});

		// post-level porn hide filters content only, not profile
		const postDecision = moderatePost(
			m.postView({
				uri: postUri,
				record: m.post({ text: 'hi' }),
				author: m.profileView({ handle: 'bob.test' }),
				labels: [m.label({ val: 'porn', uri: postUri })],
			}),
			ctx,
		);
		expect(shouldFilter(postDecision, 'content')).toBe(true);
		expect(shouldFilter(postDecision, 'profile')).toBe(false);

		// empty decision filters neither
		expect(shouldFilter([], 'content')).toBe(false);
		expect(shouldFilter([], 'profile')).toBe(false);
	});

	it('reports hidden when filtered in list mode or covered with noOverride, but not for media-only noOverride', () => {
		const bob = m.profileView({ handle: 'bob.test' });
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;

		const warnPost = m.postView({
			uri: postUri,
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: '!warn', uri: postUri })],
		});
		const hidePost = m.postView({
			uri: postUri,
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: '!hide', uri: postUri })],
		});
		const pornPost = m.postView({
			uri: postUri,
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: 'porn', uri: postUri })],
		});

		const adultEnabled = makeContext(true);
		const adultDisabled = makeContext(false);

		expect(isHidden(resolveContent(moderatePost(warnPost, adultEnabled), 'list'))).toBe(false);
		expect(isHidden(resolveContent(moderatePost(warnPost, adultEnabled), 'view'))).toBe(false);

		expect(isHidden(resolveContent(moderatePost(hidePost, adultEnabled), 'list'))).toBe(true);
		expect(isHidden(resolveContent(moderatePost(hidePost, adultEnabled), 'view'))).toBe(true);

		// porn when adult disabled: filtered in list, media-only noOverride in view (body cover is null)
		const pornDecision = moderatePost(pornPost, adultDisabled);
		expect(isHidden(resolveContent(pornDecision, 'list'))).toBe(true);
		expect(isHidden(resolveContent(pornDecision, 'view'))).toBe(false);

		// profile: blocking filters in list (and covers with noOverride), but view is not covered
		const blockedBob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ blocking: `at://${ALICE}/app.bsky.graph.block/1` }),
		});
		const blockDecision = moderateProfile(blockedBob, adultEnabled);
		expect(isHidden(resolveProfile(blockDecision, 'list'))).toBe(true);
		expect(isHidden(resolveProfile(blockDecision, 'view'))).toBe(false);
	});
});

describe('mergeCovers, getCauseKey, getBadgeKey, and getCoverKey', () => {
	it('skips falsy entries, returns null when empty, and sorts merged causes by priority', () => {
		expect(mergeCovers()).toBeNull();
		expect(mergeCovers(null, undefined, false)).toBeNull();

		const bob = m.profileView({ handle: 'bob.test' });
		const post = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [
				m.label({ val: 'porn', uri: `at://${BOB}/app.bsky.feed.post/fake` }),
				m.label({ val: '!warn', uri: `at://${BOB}/app.bsky.feed.post/fake` }),
			],
		});

		const view = resolveContent(moderatePost(post, makeContext(true)), 'view');
		// pass lower-priority media cover before higher-priority body cover
		const merged = mergeCovers(false, view.media, undefined, view.cover, null)!;

		expect(merged.noOverride).toBe(false);
		expect(merged.causes.map((c) => c.priority)).toEqual([
			ModerationPriority.WarnHigh,
			ModerationPriority.WarnMedium,
		]);
	});

	it('deduplicates equivalent built-in causes across separate moderate* calls', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ blocking: `at://${ALICE}/app.bsky.graph.block/1` }),
		});
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
		const post = m.postView({
			uri: postUri,
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: 'porn', uri: postUri })],
		});
		const external = m.externalEmbedView({
			title: 'link',
			associatedRefs: [m.strongRef({ uri: postUri })],
			associatedProfiles: [bob],
			labels: [m.label({ val: 'porn', uri: postUri })],
		}).external;

		const ctx = makeContext(true);
		const postView = resolveContent(moderatePost(post, ctx), 'view');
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
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ blocking: `at://${ALICE}/app.bsky.graph.block/1` }),
		});
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
		const ctx = makeContext(false);

		const adultOnly = resolveContent(
			moderatePost(
				m.postView({
					uri: postUri,
					record: m.post({ text: 'hi' }),
					author: m.profileView({ handle: 'bob.test' }),
					labels: [m.label({ val: 'nsfw-text', uri: postUri })],
				}),
				ctx,
			),
			'view',
		).cover!;
		const blocked = resolveContent(
			moderatePost(m.postView({ uri: postUri, record: m.post({ text: 'hi' }), author: bob }), ctx),
			'view',
		).cover!;
		const forced = resolveContent(
			moderatePost(
				m.postView({
					uri: postUri,
					record: m.post({ text: 'hi' }),
					author: m.profileView({ handle: 'bob.test' }),
					labels: [m.label({ val: '!hide', uri: postUri })],
				}),
				ctx,
			),
			'view',
		).cover!;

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
		const post = m.postView({
			record: m.post({ text: 'hi' }),
			author: m.profileView({ handle: 'bob.test' }),
			labels: [m.label({ val: 'porn', uri: `at://${BOB}/app.bsky.feed.post/fake` })],
		});

		const off1 = resolveContent(moderatePost(post, makeContext(false)), 'view').media!;
		const off2 = resolveContent(moderatePost(post, makeContext(false)), 'view').media!;
		const on = resolveContent(moderatePost(post, makeContext(true)), 'view').media!;

		expect(getCoverKey(off1)).toBe(getCoverKey(off2));
		expect(getCoverKey(off1)).not.toBe(getCoverKey(on));
	});

	it('produces distinct, stable per-cause keys across all built-in and custom cause types', () => {
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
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
			uri: postUri,
			record: m.post({ text: 'spoilers ahead' }),
			author: bob,
			labels: [m.label({ val: '!warn', uri: postUri })],
		});

		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [
				withLabels({ preferences: { adultContentEnabled: true, labelers: { [LABELER]: {} } } }),
				withRelationships(),
				withTemporaryMutes([BOB]),
				withHiddenPosts([postUri]),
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
			subject: postUri,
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
		const customWithSubject = makeCustomNote({ subject: postUri });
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
		const decision = moderateProfile(bob, makeContext(true));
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
