import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type { AppBskyActorDefs, AppBskyLabelerDefs } from '@atcute/bluesky';
import type { Did } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { type DecisionSummary, summarizeDecision } from '../_test-util/summarize.ts';
import {
	BUILTIN_LABELS,
	LabelFlags,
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
const SELF: Did = 'did:web:self.test';

const makeLabeledPost = (labels: ComAtprotoLabelDefs.Label[]) =>
	m.postView({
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
				? moderatePost(
						m.postView({
							record: m.post({ text: 'hello' }),
							author: m.profileView({ handle: 'bob.test' }),
							labels: [m.label({ val: 'custom', uri: 'at://did:web:bob.test/app.bsky.feed.post/fake' })],
						}),
						ctx,
					)
				: moderateProfile(
						m.profileView({
							handle: 'bob.test',
							labels: [
								m.label({
									val: 'custom',
									uri:
										target === 'profile'
											? 'at://did:web:bob.test/app.bsky.actor.profile/self'
											: 'did:web:bob.test',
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
		const post = m.postView({
			record: m.post({ text: 'hello' }),
			author: m.profileView({ handle: 'bob.test' }),
			labels: [m.label({ val: 'custom', uri: 'at://did:web:bob.test/app.bsky.feed.post/fake' })],
		});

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

// #region built-in defaults, sources, and self-labels

describe('labels feature rules', () => {
	it('keeps adult built-in labels defaulting to warn with AdultOnly flag', () => {
		for (const id of ['porn', 'sexual', 'graphic-media', 'nudity']) {
			expect(BUILTIN_LABELS[id]?.defaultPref).toBe('warn');
			expect(Boolean(BUILTIN_LABELS[id]!.flags & LabelFlags.AdultOnly)).toBe(true);
		}
	});

	it('distinguishes labeler-applied vs self-applied label sources and sets subject', () => {
		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						labelers: { [LABELER]: {} },
					},
				}),
			],
		});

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

		const selfApplied = moderateProfile(
			m.profileView({
				handle: 'alice.test',
				labels: [m.label({ val: 'porn', uri: 'did:web:alice.test', src: 'did:web:alice.test' })],
			}),
			ctx,
		)[0];
		expect(selfApplied).toMatchObject({
			type: 'label',
			source: null,
			subject: 'did:web:alice.test',
		});
	});

	it('ignores unsubscribed labelers and rejects NoSelf labels when self-applied', () => {
		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [
				withLabels({
					preferences: {
						adultContentEnabled: true,
						labelers: {},
					},
				}),
			],
		});

		const fromUnsubscribed = moderateProfile(
			m.profileView({
				handle: 'alice.test',
				labels: [m.label({ val: 'porn', uri: 'did:web:alice.test', src: LABELER })],
			}),
			ctx,
		);
		expect(fromUnsubscribed).toHaveLength(0);

		const selfHide = moderateProfile(
			m.profileView({
				handle: 'alice.test',
				labels: [m.label({ val: '!hide', uri: 'did:web:alice.test', src: 'did:web:alice.test' })],
			}),
			ctx,
		);
		expect(selfHide).toHaveLength(0);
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
				labels: [
					m.label({
						val: 'porn',
						uri: 'at://did:web:bob.test/app.bsky.feed.post/fake',
						src: 'did:web:bob.test',
					}),
				],
			}),
		});

		const decision = moderatePost(post, ctx);
		expect(decision).toMatchObject([{ type: 'label', source: null }]);
		// outer post belongs to viewer, so it is not filtered
		expect(summarizeDecision(decision)).toEqual({});
	});
});

// #endregion

// #region preference interpretation & helpers

describe('label preference interpretation and helpers', () => {
	it('interprets preferences with explicit appLabelers, legacy remapping, and show -> ignore', () => {
		const appLabeler: Did = 'did:web:app-labeler.test';
		const subLabeler: Did = 'did:web:sub-labeler.test';
		const unsubLabeler: Did = 'did:web:unsub-labeler.test';

		const raw: AppBskyActorDefs.Preferences = [
			{ $type: 'app.bsky.actor.defs#adultContentPref', enabled: true },
			{ $type: 'app.bsky.actor.defs#labelersPref', labelers: [{ did: subLabeler }] },
			// canonical porn comes before legacy nsfw — canonical must win
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'porn', visibility: 'warn' },
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'nsfw', visibility: 'hide' },
			// legacy gore with no canonical graphic-media — remaps to graphic-media
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'gore', visibility: 'hide' },
			// legacy suggestive mapped to sexual, normalized from 'show' -> 'ignore'
			{ $type: 'app.bsky.actor.defs#contentLabelPref', label: 'suggestive', visibility: 'show' },
			// per-labeler pref for subscribed vs unsubscribed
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
			'graphic-media': 'hide',
			sexual: 'ignore',
		});
		expect(prefs.labelers[appLabeler]).toEqual({});
		expect(prefs.labelers[subLabeler]).toEqual({ spoiler: 'hide' });
		expect(prefs.labelers[unsubLabeler]).toBeUndefined();
	});

	it('interprets labeler definitions, skipping invalid or unlisted identifiers', () => {
		const labeler: AppBskyLabelerDefs.LabelerViewDetailed = {
			uri: `at://${LABELER}/app.bsky.labeler.service/self`,
			cid: m.FAKE_CID,
			creator: m.profileView({ handle: 'labeler.test' }),
			indexedAt: m.FAKE_TIMESTAMP,
			policies: {
				labelValues: ['valid-label', '!bad'],
				labelValueDefinitions: [
					{
						identifier: 'valid-label',
						blurs: 'content',
						severity: 'alert',
						defaultSetting: 'hide',
						locales: [{ lang: 'en', name: 'Valid', description: 'Valid label' }],
					},
					{
						identifier: '!bad',
						blurs: 'content',
						severity: 'alert',
						locales: [],
					},
					{
						identifier: 'unlisted',
						blurs: 'media',
						severity: 'none',
						locales: [],
					},
				],
			},
		};

		const nonDetailed: AppBskyLabelerDefs.LabelerView = {
			uri: `at://did:web:other-labeler.test/app.bsky.labeler.service/self`,
			cid: m.FAKE_CID,
			creator: m.profileView({ handle: 'other-labeler.test' }),
			indexedAt: m.FAKE_TIMESTAMP,
		};

		const defs = interpretLabelerDefinitions([labeler, nonDetailed]);
		expect(Object.keys(defs)).toEqual([LABELER]);
		expect(Object.keys(defs[LABELER]!)).toEqual(['valid-label']);
		expect(interpretLabelerDefinition({ policies: labeler.policies })['valid-label']).toMatchObject({
			identifier: 'valid-label',
			blur: 'content',
			severity: 'alert',
			defaultPref: 'hide',
		});
	});

	it('normalizes defaultSetting "show" to "ignore" and ignores severity on unknown blurs', () => {
		expect(
			interpretLabelValueDefinition({
				identifier: 'show-by-default',
				blurs: 'content',
				severity: 'inform',
				defaultSetting: 'show',
				locales: [],
			}),
		).toMatchObject({ defaultPref: 'ignore', blur: 'content', severity: 'inform' });

		expect(
			interpretLabelValueDefinition({
				identifier: 'future-blur',
				blurs: 'future-surface',
				severity: 'alert',
				locales: [],
			}),
		).toMatchObject({ blur: 'none', severity: 'none' });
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

		const post = m.postView({
			record: m.post({ text: 'hi' }),
			author: m.profileView({ handle: 'bob.test' }),
			labels: [m.label({ val: 'gore', uri: 'at://did:web:bob.test/app.bsky.feed.post/fake', src: LABELER })],
		});

		expect(summarizeDecision(moderatePost(post, ctx))).toEqual({
			content: { filter: true, media: true },
		});
	});

	it('honors label expiry (exp) and negation (neg)', () => {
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

		const uri = 'at://did:web:bob.test/app.bsky.feed.post/fake' as const;

		// expired label is skipped; future exp is enforced
		expect(
			moderatePost(
				makeLabeledPost([{ ...m.label({ val: 'porn', uri }), exp: '2000-01-01T00:00:00.000Z' }]),
				ctx,
			),
		).toHaveLength(0);
		expect(
			moderatePost(
				makeLabeledPost([{ ...m.label({ val: 'porn', uri }), exp: '2999-01-01T00:00:00.000Z' }]),
				ctx,
			),
		).toHaveLength(1);

		// standalone neg: true is never applied as a positive label
		expect(
			moderatePost(makeLabeledPost([{ ...m.label({ val: 'porn', uri }), neg: true }]), ctx),
		).toHaveLength(0);

		// neg: true cancels an earlier positive label for the same (src, uri, val)
		expect(
			moderatePost(
				makeLabeledPost([
					{ ...m.label({ val: 'porn', uri }), cts: '2026-01-01T00:00:00.000Z' },
					{ ...m.label({ val: 'porn', uri }), cts: '2026-01-02T00:00:00.000Z', neg: true },
				]),
				ctx,
			),
		).toHaveLength(0);

		// a later positive label after a negation re-applies
		expect(
			moderatePost(
				makeLabeledPost([
					{ ...m.label({ val: 'porn', uri }), cts: '2026-01-01T00:00:00.000Z' },
					{ ...m.label({ val: 'porn', uri }), cts: '2026-01-02T00:00:00.000Z', neg: true },
					{ ...m.label({ val: 'porn', uri }), cts: '2026-01-03T00:00:00.000Z' },
				]),
				ctx,
			),
		).toHaveLength(1);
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
					uri: 'at://did:web:bob.test/app.bsky.actor.profile/self',
					src: 'did:web:bob.test',
				}),
			],
		});

		const decision = moderateProfile(profile, ctx);
		expect(seenTargets).toEqual(['profile']);
		expect(decision).toMatchObject([{ type: 'label', target: 'account', noOverride: 'forced' }]);
	});

	it('resolves preferences with labeler > global > default precedence and adult/non-configurable overrides', () => {
		const prefs = {
			adultContentEnabled: true,
			global: { porn: 'ignore' as const },
			labelers: { [LABELER]: { porn: 'hide' as const } },
		};

		expect(resolveLabelPreference(BUILTIN_LABELS['!hide']!, prefs, LABELER)).toBe('hide');
		expect(resolveLabelPreference(BUILTIN_LABELS.porn!, prefs, LABELER)).toBe('hide');
		expect(resolveLabelPreference(BUILTIN_LABELS.porn!, prefs)).toBe('ignore');
		expect(resolveLabelPreference(BUILTIN_LABELS.nudity!, prefs, LABELER)).toBe('warn');
		expect(
			resolveLabelPreference(BUILTIN_LABELS.porn!, { ...prefs, adultContentEnabled: false }, LABELER),
		).toBe('hide');
	});

	it('selects localized label strings with exact, primary-subtag, and first-locale fallback', () => {
		const def = interpretLabelValueDefinition({
			identifier: 'spoiler',
			blurs: 'content',
			severity: 'inform',
			locales: [
				{ lang: 'en', name: 'Spoiler', description: 'English' },
				{ lang: 'pt-BR', name: 'Spoiler BR', description: 'Portuguese BR' },
				{ lang: 'ja', name: 'ネタバレ', description: 'Japanese' },
			],
		});

		expect(getLabelStrings(def, ['pt-BR', 'en'])?.name).toBe('Spoiler BR');
		expect(getLabelStrings(def, ['pt-PT'])?.name).toBe('Spoiler BR');
		expect(getLabelStrings(def, ['ja-JP'])?.name).toBe('ネタバレ');
		expect(getLabelStrings(def, ['fr'])?.name).toBe('Spoiler');
		expect(getLabelStrings(BUILTIN_LABELS.porn!, ['en'])).toBeUndefined();
	});
});

// #endregion
