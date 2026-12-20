import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type { AppBskyActorDefs, AppBskyLabelerDefs } from '@atcute/bluesky';
import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { type DecisionSummary, summarizeDecision } from '../_test-util/summarize.ts';
import {
	BUILTIN_LABELS,
	LabelFlags,
	ModerationPriority,
	createModerationContext,
	getLabelStrings,
	interpretLabelPreferences,
	interpretLabelValueDefinition,
	interpretLabelerDefinition,
	interpretLabelerDefinitions,
	lookupLabelDefinition,
	moderatePost,
	moderateProfile,
	resolveLabelPreference,
	withLabels,
} from '../index.ts';

const LABELER: Did = m.FAKE_LABELER_DID;
const OTHER_LABELER: Did = 'did:web:other-labeler.test';
const SELF: Did = 'did:web:self.test';
const BOB: Did = 'did:web:bob.test';
const BOB_POST_URI: ResourceUri = `at://${BOB}/app.bsky.feed.post/fake`;

const makeLabeledPost = (labels: ComAtprotoLabelDefs.Label[]) =>
	m.postView({
		uri: BOB_POST_URI,
		record: m.post({ text: 'hi' }),
		author: m.profileView({ handle: 'bob.test' }),
		labels,
	});

// #region custom label matrix

interface CustomLabelRow {
	blurs: 'content' | 'media' | 'none';
	severity: 'alert' | 'inform' | 'none';
	account: DecisionSummary;
	profile: DecisionSummary;
	post: DecisionSummary;
}

const CUSTOM_MATRIX: CustomLabelRow[] = [
	{
		blurs: 'content',
		severity: 'alert',
		account: {
			content: { filter: true, cover: 'list', badge: { view: 'alert' } },
			profile: { filter: true, badge: 'alert' },
		},
		profile: { profile: { badge: 'alert' } },
		post: { content: { filter: true, cover: 'list', badge: { view: 'alert' } } },
	},
	{
		blurs: 'content',
		severity: 'inform',
		account: {
			content: { filter: true, cover: 'list', badge: { view: 'inform' } },
			profile: { filter: true, badge: 'inform' },
		},
		profile: { profile: { badge: 'inform' } },
		post: { content: { filter: true, cover: 'list', badge: { view: 'inform' } } },
	},
	{
		blurs: 'content',
		severity: 'none',
		account: {
			content: { filter: true, cover: 'list' },
			profile: { filter: true },
		},
		profile: {},
		post: { content: { filter: true, cover: 'list' } },
	},
	{
		blurs: 'media',
		severity: 'alert',
		account: {
			content: { filter: true },
			profile: { filter: true, media: true, badge: 'alert' },
		},
		profile: { profile: { media: true, badge: 'alert' } },
		post: { content: { filter: true, media: true } },
	},
	{
		blurs: 'media',
		severity: 'inform',
		account: {
			content: { filter: true },
			profile: { filter: true, media: true, badge: 'inform' },
		},
		profile: { profile: { media: true, badge: 'inform' } },
		post: { content: { filter: true, media: true } },
	},
	{
		blurs: 'media',
		severity: 'none',
		account: {
			content: { filter: true },
			profile: { filter: true, media: true },
		},
		profile: { profile: { media: true } },
		post: { content: { filter: true, media: true } },
	},
	{
		blurs: 'none',
		severity: 'alert',
		account: {
			content: { filter: true, badge: 'alert' },
			profile: { filter: true, badge: 'alert' },
		},
		profile: { profile: { badge: 'alert' } },
		post: { content: { filter: true, badge: 'alert' } },
	},
	{
		blurs: 'none',
		severity: 'inform',
		account: {
			content: { filter: true, badge: 'inform' },
			profile: { filter: true, badge: 'inform' },
		},
		profile: { profile: { badge: 'inform' } },
		post: { content: { filter: true, badge: 'inform' } },
	},
	{
		blurs: 'none',
		severity: 'none',
		account: {
			content: { filter: true },
			profile: { filter: true },
		},
		profile: {},
		post: { content: { filter: true } },
	},
];

const makeCustomContext = (
	blurs: ComAtprotoLabelDefs.LabelValueDefinition['blurs'],
	severity: ComAtprotoLabelDefs.LabelValueDefinition['severity'],
	adultOnly = false,
	adultContentEnabled = true,
) => {
	const def = interpretLabelValueDefinition({
		identifier: 'custom',
		blurs,
		severity,
		adultOnly,
		defaultSetting: 'warn',
		locales: [],
	});

	return createModerationContext({
		viewerDid: SELF,
		features: [
			withLabels({
				preferences: {
					adultContentEnabled,
					labelers: { [LABELER]: { custom: 'hide' } },
				},
				definitions: { [LABELER]: { custom: def } },
			}),
		],
	});
};

describe('custom label matrix', () => {
	const rows = CUSTOM_MATRIX.flatMap((row) => [
		{ blurs: row.blurs, severity: row.severity, target: 'post' as const, expected: row.post },
		{ blurs: row.blurs, severity: row.severity, target: 'profile' as const, expected: row.profile },
		{ blurs: row.blurs, severity: row.severity, target: 'account' as const, expected: row.account },
	]);

	it.each(rows)('blurs=$blurs severity=$severity target=$target', ({ blurs, severity, target, expected }) => {
		const ctx = makeCustomContext(blurs, severity);
		const decision =
			target === 'post'
				? moderatePost(makeLabeledPost([m.label({ val: 'custom', uri: BOB_POST_URI })]), ctx)
				: moderateProfile(
						m.profileView({
							handle: 'bob.test',
							labels: [
								m.label({
									val: 'custom',
									uri: target === 'profile' ? `at://${BOB}/app.bsky.actor.profile/self` : BOB,
								}),
							],
						}),
						ctx,
					);

		expect(summarizeDecision(decision)).toEqual(expected);
	});

	it('covers content in both list and view for adultOnly blur=content labels', () => {
		const ctxEnabled = makeCustomContext('content', 'alert', true, true);
		const ctxDisabled = makeCustomContext('content', 'alert', true, false);
		const post = makeLabeledPost([m.label({ val: 'custom', uri: BOB_POST_URI })]);

		expect(summarizeDecision(moderatePost(post, ctxEnabled))).toEqual({
			content: { filter: true, cover: 'always' },
		});
		expect(summarizeDecision(moderatePost(post, ctxDisabled))).toEqual({
			content: { filter: true, cover: 'always:adult' },
		});
	});

	it.each(rows)(
		'quoted post downgrade: blurs=$blurs severity=$severity target=$target',
		({ blurs, severity, target }) => {
			const ctx = makeCustomContext(blurs, severity);
			const quotedPostLabels =
				target === 'post'
					? [m.label({ val: 'custom', uri: 'at://did:web:carla.test/app.bsky.feed.post/fake' })]
					: undefined;
			const quotedAuthorLabels =
				target === 'profile'
					? [m.label({ val: 'custom', uri: 'at://did:web:carla.test/app.bsky.actor.profile/self' })]
					: target === 'account'
						? [m.label({ val: 'custom', uri: 'did:web:carla.test' })]
						: undefined;

			const post = m.postView({
				record: m.post({ text: 'quoting' }),
				author: m.profileView({ handle: 'bob.test' }),
				embed: m.embedRecordView({
					record: m.post({ text: 'quoted' }),
					labels: quotedPostLabels,
					author: m.profileView({ handle: 'carla.test', labels: quotedAuthorLabels }),
				}),
			});

			const expected: DecisionSummary =
				target === 'account'
					? { content: { filter: true }, profile: { filter: true } }
					: target === 'post'
						? { content: { filter: true } }
						: {};

			expect(summarizeDecision(moderatePost(post, ctx))).toEqual(expected);
		},
	);
});

// #endregion

// #region evaluation rules: sources, overrides, self-labels, priorities, exp/neg

describe('withLabels evaluation rules', () => {
	it('keeps adult built-in labels defaulting to warn with AdultOnly flag', () => {
		for (const id of ['porn', 'sexual', 'graphic-media', 'nudity']) {
			expect(BUILTIN_LABELS[id]?.defaultPref).toBe('warn');
			expect(Boolean(BUILTIN_LABELS[id]!.flags & LabelFlags.AdultOnly)).toBe(true);
		}
		expect(BUILTIN_LABELS.gore).toBe(BUILTIN_LABELS['graphic-media']);
	});

	it('applies built-in gore alias using graphic-media preferences', () => {
		const ctx = createModerationContext({
			viewerDid: 'did:web:alice.test',
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { 'graphic-media': 'hide' },
						labelers: { [LABELER]: {} },
					},
				}),
			],
		});

		const decision = moderatePost(makeLabeledPost([m.label({ val: 'gore', uri: BOB_POST_URI })]), ctx);
		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, media: true },
		});
	});

	it('prioritizes custom labeler definitions over built-ins, while protecting imperative !labels', () => {
		const customPorn = interpretLabelValueDefinition({
			identifier: 'porn',
			blurs: 'none',
			severity: 'inform',
			defaultSetting: 'warn',
			locales: [],
		});
		const fakeHide = interpretLabelValueDefinition({
			identifier: '!hide',
			blurs: 'none',
			severity: 'inform',
			defaultSetting: 'warn',
			locales: [],
		});

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'warn' },
						labelers: { [LABELER]: {} },
					},
					definitions: { [LABELER]: { porn: customPorn, '!hide': fakeHide } },
				}),
			],
		});

		// custom definition overrides built-in 'porn' for this labeler
		const pornRes = moderatePost(makeLabeledPost([m.label({ val: 'porn', uri: BOB_POST_URI })]), ctx);
		expect(summarizeDecision(pornRes)).toEqual({ content: { badge: 'inform' } });

		// imperative '!hide' cannot be overridden by custom definitions
		const hideRes = moderatePost(makeLabeledPost([m.label({ val: '!hide', uri: BOB_POST_URI })]), ctx);
		expect(summarizeDecision(hideRes)).toEqual({ content: { filter: true, cover: 'always:forced' } });
	});

	it('respects custom label defaultSetting (hide, warn, ignore) and ignores invalid identifiers', () => {
		const defs = {
			'default-hide': interpretLabelValueDefinition({
				identifier: 'default-hide',
				blurs: 'content',
				severity: 'inform',
				defaultSetting: 'hide',
				locales: [],
			}),
			'default-warn': interpretLabelValueDefinition({
				identifier: 'default-warn',
				blurs: 'content',
				severity: 'inform',
				defaultSetting: 'warn',
				locales: [],
			}),
			'default-ignore': interpretLabelValueDefinition({
				identifier: 'default-ignore',
				blurs: 'content',
				severity: 'inform',
				defaultSetting: 'ignore',
				locales: [],
			}),
			BadLabel: interpretLabelValueDefinition({
				identifier: 'BadLabel',
				blurs: 'content',
				severity: 'alert',
				defaultSetting: 'hide',
				locales: [],
			}),
			'bad/label': interpretLabelValueDefinition({
				identifier: 'bad/label',
				blurs: 'content',
				severity: 'alert',
				defaultSetting: 'hide',
				locales: [],
			}),
		};

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						labelers: { [LABELER]: { BadLabel: 'hide', 'bad/label': 'hide' } },
					},
					definitions: { [LABELER]: defs },
				}),
			],
		});

		expect(
			summarizeDecision(
				moderatePost(makeLabeledPost([m.label({ val: 'default-hide', uri: BOB_POST_URI })]), ctx),
			),
		).toEqual({ content: { filter: true, cover: 'list', badge: { view: 'inform' } } });

		expect(
			summarizeDecision(
				moderatePost(makeLabeledPost([m.label({ val: 'default-warn', uri: BOB_POST_URI })]), ctx),
			),
		).toEqual({ content: { cover: 'list', badge: { view: 'inform' } } });

		expect(
			moderatePost(makeLabeledPost([m.label({ val: 'default-ignore', uri: BOB_POST_URI })]), ctx),
		).toHaveLength(0);

		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'BadLabel', uri: BOB_POST_URI }),
					m.label({ val: 'bad/label', uri: BOB_POST_URI }),
				]),
				ctx,
			),
		).toHaveLength(0);
	});

	it('distinguishes labeler-applied vs self-applied sources, ignoring unsubscribed labelers and NoSelf self-labels', () => {
		const customDef = interpretLabelValueDefinition({
			identifier: 'spoiler',
			blurs: 'content',
			severity: 'inform',
			locales: [],
		});

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'warn' },
						// bob is also a subscribed labeler with a different per-labeler override
						labelers: { [LABELER]: {}, [BOB]: { porn: 'hide' } },
					},
					definitions: { [BOB]: { spoiler: customDef } },
				}),
			],
		});

		// labeler-applied
		const labelerApplied = moderateProfile(
			m.profileView({
				handle: 'alice.test',
				labels: [m.label({ val: 'porn', uri: 'did:web:alice.test', src: LABELER })],
			}),
			ctx,
		)[0];
		expect(labelerApplied).toMatchObject({
			type: 'label',
			source: LABELER,
			subject: 'did:web:alice.test',
		});

		// self-applied uses global pref ('warn'), not per-labeler override ('hide'), even when owner is subscribed
		const selfApplied = moderateProfile(
			m.profileView({
				handle: 'bob.test',
				labels: [m.label({ val: 'porn', uri: BOB, src: BOB })],
			}),
			ctx,
		)[0];
		expect(selfApplied).toMatchObject({
			type: 'label',
			source: null,
			pref: 'warn',
			subject: BOB,
		});

		// unsubscribed labeler is ignored
		expect(
			moderateProfile(
				m.profileView({
					handle: 'alice.test',
					labels: [m.label({ val: 'porn', uri: 'did:web:alice.test', src: OTHER_LABELER })],
				}),
				ctx,
			),
		).toHaveLength(0);

		// built-in NoSelf (!hide, !warn) and custom labels (which have NoSelf) cannot be self-applied
		expect(
			moderateProfile(
				m.profileView({
					handle: 'bob.test',
					labels: [
						m.label({ val: '!hide', uri: BOB, src: BOB }),
						m.label({ val: '!warn', uri: BOB, src: BOB }),
						m.label({ val: 'spoiler', uri: BOB, src: BOB }),
					],
				}),
				ctx,
			),
		).toHaveLength(0);
	});

	it('recognizes self-applied labels on a quoted post when the outer post is authored by viewer', () => {
		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'hide' },
						labelers: {},
					},
				}),
			],
		});

		// bob self-labeled his post with porn; self quotes bob.
		// isMe for the quote part is false (bob !== self), while isOwnSubject is true (outer post is self's).
		const post = m.postView({
			record: m.post({ text: 'my quote' }),
			author: m.profileView({ handle: 'self.test' }),
			embed: m.embedRecordView({
				record: m.post({ text: 'bobs post' }),
				author: m.profileView({ handle: 'bob.test' }),
				labels: [m.label({ val: 'porn', uri: BOB_POST_URI, src: BOB })],
			}),
		});

		const decision = moderatePost(post, ctx);
		expect(decision).toMatchObject([{ type: 'label', source: null }]);
		expect(summarizeDecision(decision)).toEqual({});
	});

	it('assigns priorities across Forced, Hide, WarnHigh, WarnMedium, and Inform levels', () => {
		const defs = {
			'content-warn': interpretLabelValueDefinition({
				identifier: 'content-warn',
				blurs: 'content',
				severity: 'alert',
				defaultSetting: 'warn',
				locales: [],
			}),
			'adult-content': interpretLabelValueDefinition({
				identifier: 'adult-content',
				blurs: 'content',
				severity: 'none',
				adultOnly: true,
				defaultSetting: 'warn',
				locales: [],
			}),
			'badge-only': interpretLabelValueDefinition({
				identifier: 'badge-only',
				blurs: 'none',
				severity: 'inform',
				defaultSetting: 'warn',
				locales: [],
			}),
		};

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'hide', sexual: 'warn' },
						labelers: { [LABELER]: {} },
					},
					definitions: { [LABELER]: defs },
				}),
			],
		});

		const priorityOf = (val: string) =>
			moderatePost(makeLabeledPost([m.label({ val, uri: BOB_POST_URI })]), ctx)[0]!.priority;

		expect(priorityOf('!hide')).toBe(ModerationPriority.Forced);
		expect(priorityOf('porn')).toBe(ModerationPriority.Hide);
		expect(priorityOf('!warn')).toBe(ModerationPriority.WarnHigh);
		expect(priorityOf('adult-content')).toBe(ModerationPriority.WarnHigh);
		expect(priorityOf('content-warn')).toBe(ModerationPriority.WarnMedium);
		expect(priorityOf('sexual')).toBe(ModerationPriority.WarnMedium);
		expect(priorityOf('badge-only')).toBe(ModerationPriority.Inform);
	});

	it('honors label expiry (exp), ignoring invalid exp timestamps', () => {
		const ctx = createModerationContext({
			viewerDid: 'did:web:alice.test',
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'warn' },
						labelers: { [LABELER]: {} },
					},
				}),
			],
		});

		expect(
			moderatePost(
				makeLabeledPost([m.label({ val: 'porn', uri: BOB_POST_URI, exp: '2000-01-01T00:00:00.000Z' })]),
				ctx,
			),
		).toHaveLength(0);

		expect(
			moderatePost(
				makeLabeledPost([m.label({ val: 'porn', uri: BOB_POST_URI, exp: '2999-01-01T00:00:00.000Z' })]),
				ctx,
			),
		).toHaveLength(1);

		// unparseable exp is treated as non-expiring
		expect(
			moderatePost(makeLabeledPost([m.label({ val: 'porn', uri: BOB_POST_URI, exp: 'not-a-date' })]), ctx),
		).toHaveLength(1);
	});

	it('honors label negation (neg) scoped by (src, uri, val) and timestamp ordering', () => {
		const ctx = createModerationContext({
			viewerDid: 'did:web:alice.test',
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						global: { porn: 'warn', sexual: 'warn' },
						labelers: { [LABELER]: {}, [OTHER_LABELER]: {} },
					},
				}),
			],
		});

		// standalone neg: true is never applied
		expect(
			moderatePost(makeLabeledPost([m.label({ val: 'porn', uri: BOB_POST_URI, neg: true })]), ctx),
		).toHaveLength(0);

		// later neg cancels earlier positive label
		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-01T00:00:00.000Z' }),
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-02T00:00:00.000Z', neg: true }),
				]),
				ctx,
			),
		).toHaveLength(0);

		// equal timestamp: later array entry wins (neg cancels positive)
		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-01T00:00:00.000Z' }),
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-01T00:00:00.000Z', neg: true }),
				]),
				ctx,
			),
		).toHaveLength(0);

		// older neg appearing later in the array does NOT cancel a newer positive label
		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-03T00:00:00.000Z' }),
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-01T00:00:00.000Z', neg: true }),
				]),
				ctx,
			),
		).toHaveLength(1);

		// later positive label after a negation re-applies
		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-01T00:00:00.000Z' }),
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-02T00:00:00.000Z', neg: true }),
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-03T00:00:00.000Z' }),
				]),
				ctx,
			),
		).toHaveLength(1);

		// negation from another labeler or for another val does not cancel
		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'porn', uri: BOB_POST_URI, src: LABELER, cts: '2026-01-01T00:00:00.000Z' }),
					m.label({
						val: 'porn',
						uri: BOB_POST_URI,
						src: OTHER_LABELER,
						cts: '2026-01-02T00:00:00.000Z',
						neg: true,
					}),
					m.label({
						val: 'sexual',
						uri: BOB_POST_URI,
						src: LABELER,
						cts: '2026-01-02T00:00:00.000Z',
						neg: true,
					}),
				]),
				ctx,
			),
		).toHaveLength(1);

		// unparseable cts falls back to array order
		expect(
			moderatePost(
				makeLabeledPost([
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: 'invalid' }),
					m.label({ val: 'porn', uri: BOB_POST_URI, cts: '2026-01-01T00:00:00.000Z', neg: true }),
				]),
				ctx,
			),
		).toHaveLength(0);
	});

	it('elevates !no-unauthenticated on profile records to account target inside withLabels only', () => {
		const seenTargets: string[] = [];
		const ctx = createModerationContext({
			viewerDid: undefined,
			features: [
				{
					labels(_labels, scope) {
						seenTargets.push(scope.target);
					},
				},
				withLabels({
					preferences: { adultContentEnabled: false, labelers: {} },
				}),
			],
		});

		const profile = m.profileView({
			handle: 'bob.test',
			labels: [
				m.label({
					val: '!no-unauthenticated',
					uri: `at://${BOB}/app.bsky.actor.profile/self`,
					src: BOB,
				}),
			],
		});

		const decision = moderateProfile(profile, ctx);
		expect(seenTargets).toEqual(['profile']);
		expect(decision).toMatchObject([
			{ type: 'label', target: 'account', source: null, noOverride: 'forced' },
		]);
	});
});

// #endregion

// #region interpretation & helpers

describe('label preference interpretation and helpers', () => {
	it('interprets preferences with appLabelers, legacy remapping regardless of order, and show -> ignore', () => {
		const appLabeler: Did = 'did:web:app-labeler.test';
		const subLabeler: Did = 'did:web:sub-labeler.test';
		const unsubLabeler: Did = 'did:web:unsub-labeler.test';

		const raw: AppBskyActorDefs.Preferences = [
			{ $type: 'app.bsky.actor.defs#adultContentPref', enabled: true },
			{ $type: 'app.bsky.actor.defs#labelersPref', labelers: [{ did: subLabeler }] },
			// canonical porn before legacy nsfw: canonical wins
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'porn', visibility: 'warn' },
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'nsfw', visibility: 'hide' },
			// legacy gore before canonical graphic-media: canonical also wins
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'gore', visibility: 'hide' },
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'graphic-media', visibility: 'warn' },
			// legacy suggestive with no canonical sexual: remaps and normalizes 'show' -> 'ignore'
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'suggestive', visibility: 'show' },
			// unknown visibility is ignored
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'nudity', visibility: 'unknown' },
			// per-labeler prefs: kept for appLabeler & subLabeler without legacy remapping, dropped for unsubLabeler
			{
				$type: 'app.bsky.actor.defs#contentLabelPref',
				labelerDid: appLabeler,
				label: 'nsfw',
				visibility: 'hide',
			},
			{
				$type: 'app.bsky.actor.defs#contentLabelPref',
				labelerDid: subLabeler,
				label: 'spoiler',
				visibility: 'hide',
			},
			{
				$type: 'app.bsky.actor.defs#contentLabelPref',
				labelerDid: unsubLabeler,
				label: 'spoiler',
				visibility: 'hide',
			},
		];

		const prefs = interpretLabelPreferences(raw, { appLabelers: [appLabeler] });

		expect(prefs.adultContentEnabled).toBe(true);
		expect(prefs.global).toEqual({
			porn: 'warn',
			'graphic-media': 'warn',
			sexual: 'ignore',
		});
		expect(prefs.labelers[appLabeler]).toEqual({ nsfw: 'hide' });
		expect(prefs.labelers[subLabeler]).toEqual({ spoiler: 'hide' });
		expect(prefs.labelers[unsubLabeler]).toBeUndefined();
	});

	it('defaults adultContentEnabled to false when adultContentPref is absent or enabled is omitted', () => {
		expect(interpretLabelPreferences([], { appLabelers: [] })).toEqual({
			adultContentEnabled: false,
			global: {},
			labelers: {},
		});

		expect(
			interpretLabelPreferences([{ $type: 'app.bsky.actor.defs#adultContentPref' }], { appLabelers: [] })
				.adultContentEnabled,
		).toBe(false);
	});

	it('interprets labeler definitions, skipping invalid or unlisted identifiers and non-detailed views', () => {
		const labeler: AppBskyLabelerDefs.LabelerViewDetailed = {
			uri: `at://${LABELER}/app.bsky.labeler.service/self`,
			cid: m.FAKE_CID,
			creator: m.profileView({ handle: 'labeler.test' }),
			indexedAt: m.FAKE_TIMESTAMP,
			policies: {
				labelValues: ['valid-label', '!bad', 'BadCase', 'bad_name'],
				labelValueDefinitions: [
					{
						identifier: 'valid-label',
						blurs: 'content',
						severity: 'alert',
						defaultSetting: 'hide',
						locales: [{ lang: 'en', name: 'Valid', description: 'Valid label' }],
					},
					{ identifier: '!bad', blurs: 'content', severity: 'alert', locales: [] },
					{ identifier: 'BadCase', blurs: 'content', severity: 'alert', locales: [] },
					{ identifier: 'bad_name', blurs: 'content', severity: 'alert', locales: [] },
					{ identifier: 'unlisted', blurs: 'media', severity: 'none', locales: [] },
				],
			},
		};

		const emptyLabeler: AppBskyLabelerDefs.LabelerViewDetailed = {
			...labeler,
			creator: m.profileView({ handle: 'empty-labeler.test' }),
			policies: { labelValues: [] },
		};

		const nonDetailed: AppBskyLabelerDefs.LabelerView = {
			uri: `at://${OTHER_LABELER}/app.bsky.labeler.service/self`,
			cid: m.FAKE_CID,
			creator: m.profileView({ handle: 'other-labeler.test' }),
			indexedAt: m.FAKE_TIMESTAMP,
		};

		const defs = interpretLabelerDefinitions([labeler, emptyLabeler, nonDetailed]);
		expect(Object.keys(defs)).toEqual([LABELER, 'did:web:empty-labeler.test']);
		expect(Object.keys(defs[LABELER]!)).toEqual(['valid-label']);
		expect(defs['did:web:empty-labeler.test']).toEqual({});
		expect(interpretLabelerDefinition({ policies: labeler.policies })['valid-label']).toMatchObject({
			identifier: 'valid-label',
			blur: 'content',
			severity: 'alert',
			defaultPref: 'hide',
			flags: LabelFlags.NoSelf,
		});
	});

	it('normalizes defaultSetting, unknown blurs, unknown severity, and adultOnly in interpretLabelValueDefinition', () => {
		expect(
			interpretLabelValueDefinition({
				identifier: 'show-by-default',
				blurs: 'content',
				severity: 'inform',
				defaultSetting: 'show',
				locales: [],
			}),
		).toMatchObject({ defaultPref: 'ignore', blur: 'content', severity: 'inform', flags: LabelFlags.NoSelf });

		expect(
			interpretLabelValueDefinition({
				identifier: 'future-blur',
				blurs: 'future-surface',
				severity: 'alert',
				defaultSetting: 'bogus',
				adultOnly: true,
				locales: [],
			}),
		).toMatchObject({
			defaultPref: 'warn',
			blur: 'none',
			severity: 'none',
			flags: LabelFlags.NoSelf | LabelFlags.AdultOnly,
		});

		expect(
			interpretLabelValueDefinition({
				identifier: 'future-severity',
				blurs: 'media',
				severity: 'future-severity',
				locales: [],
			}),
		).toMatchObject({ blur: 'media', severity: 'none' });
	});

	it('looks up definitions with built-ins protected from custom overrides and prototype keys guarded', () => {
		const customHide = interpretLabelValueDefinition({
			identifier: '!hide',
			blurs: 'none',
			severity: 'none',
			locales: [],
		});
		const customSpoiler = interpretLabelValueDefinition({
			identifier: 'spoiler',
			blurs: 'content',
			severity: 'inform',
			locales: [],
		});
		const defs = { [LABELER]: { '!hide': customHide, spoiler: customSpoiler } };

		expect(lookupLabelDefinition({ src: LABELER, val: '!hide' }, defs)).toBe(BUILTIN_LABELS['!hide']);
		expect(lookupLabelDefinition({ src: LABELER, val: 'gore' }, defs)).toBe(BUILTIN_LABELS.gore);
		expect(lookupLabelDefinition({ src: LABELER, val: 'spoiler' }, defs)).toBe(customSpoiler);
		expect(lookupLabelDefinition({ src: LABELER, val: 'unknown' }, defs)).toBeUndefined();
		expect(lookupLabelDefinition({ src: LABELER, val: 'constructor' }, defs)).toBeUndefined();
		expect(lookupLabelDefinition({ src: LABELER, val: 'toString' }, defs)).toBeUndefined();
	});

	it('resolves preferences with labeler > global > default precedence, undefined fallthrough, and overrides', () => {
		const prefs = {
			adultContentEnabled: true,
			global: { porn: 'ignore' as const, sexual: 'hide' as const },
			labelers: {
				[LABELER]: { porn: 'hide' as const, sexual: undefined },
			},
		};

		expect(resolveLabelPreference(BUILTIN_LABELS['!hide']!, prefs, LABELER)).toBe('hide');
		expect(resolveLabelPreference(BUILTIN_LABELS['!warn']!, prefs, LABELER)).toBe('warn');
		expect(resolveLabelPreference(BUILTIN_LABELS.porn!, prefs, LABELER)).toBe('hide');
		expect(resolveLabelPreference(BUILTIN_LABELS.porn!, prefs)).toBe('ignore');
		// explicit undefined in per-labeler prefs falls through to global
		expect(resolveLabelPreference(BUILTIN_LABELS.sexual!, prefs, LABELER)).toBe('hide');
		expect(resolveLabelPreference(BUILTIN_LABELS.nudity!, prefs, LABELER)).toBe('warn');
		expect(
			resolveLabelPreference(BUILTIN_LABELS.porn!, { ...prefs, adultContentEnabled: false }, LABELER),
		).toBe('hide');
	});

	it('selects localized label strings with case-insensitive exact, primary-subtag, and first-locale fallback', () => {
		const def = interpretLabelValueDefinition({
			identifier: 'spoiler',
			blurs: 'content',
			severity: 'inform',
			locales: [
				{ lang: 'en', name: 'Spoiler', description: 'English' },
				{ lang: 'pt-PT', name: 'Spoiler PT', description: 'Portuguese PT' },
				{ lang: 'pt-BR', name: 'Spoiler BR', description: 'Portuguese BR' },
				{ lang: 'ja', name: 'ネタバレ', description: 'Japanese' },
			],
		});

		// exact match beats earlier primary-subtag match (pt-BR beats pt-PT) and is case-insensitive
		expect(getLabelStrings(def, ['pt-br', 'en'])).toEqual({
			name: 'Spoiler BR',
			description: 'Portuguese BR',
		});
		// primary-subtag match picks the first locale sharing the primary subtag
		expect(getLabelStrings(def, ['pt-AO'])?.name).toBe('Spoiler PT');
		expect(getLabelStrings(def, ['ja-JP'])?.name).toBe('ネタバレ');
		// language priority: earlier preferred language's primary match wins over later language's exact match
		expect(getLabelStrings(def, ['ja-JP', 'en'])?.name).toBe('ネタバレ');
		// unknown language or empty preference list falls back to first defined locale
		expect(getLabelStrings(def, ['fr'])?.name).toBe('Spoiler');
		expect(getLabelStrings(def, [])?.name).toBe('Spoiler');
		// definition without locales returns undefined
		expect(getLabelStrings(BUILTIN_LABELS.porn!, ['en'])).toBeUndefined();
	});
});

// #endregion
