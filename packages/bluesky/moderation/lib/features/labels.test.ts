import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type { AppBskyActorDefs, AppBskyLabelerDefs } from '@atcute/bluesky';
import type { Did, GenericUri, Handle, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import { createLabelContext, labelDefinition } from '../_test-util/context.ts';
import * as m from '../_test-util/mock.ts';
import { type DecisionSummary, summarizeDecision } from '../_test-util/summarize.ts';
import {
	BUILTIN_LABELS,
	LabelFlags,
	type ModerationContext,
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
const BOB: Did = 'did:web:bob.test';
const BOB_POST_URI: ResourceUri = `at://${BOB}/app.bsky.feed.post/fake`;

const postLabel = (val: string, overrides: Partial<ComAtprotoLabelDefs.Label> = {}) => {
	return { ...m.label({ val, uri: BOB_POST_URI }), ...overrides };
};

const moderateLabeledPost = (ctx: ModerationContext, ...labels: (string | ComAtprotoLabelDefs.Label)[]) => {
	const post = m.postView({
		uri: BOB_POST_URI,
		record: m.post({ text: 'hi' }),
		author: m.profileView({ handle: 'bob.test' }),
		labels: labels.map((label) => (typeof label === 'string' ? postLabel(label) : label)),
	});

	return moderatePost(post, ctx);
};

const moderateLabeledProfile = (
	ctx: ModerationContext,
	handle: Handle,
	...labels: ComAtprotoLabelDefs.Label[]
) => {
	return moderateProfile(m.profileView({ handle, labels }), ctx);
};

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

describe('custom label matrix', () => {
	const hideCustom = { labelers: { [LABELER]: { custom: 'hide' as const } } };

	it.each(CUSTOM_MATRIX)('blurs=$blurs severity=$severity', ({ blurs, severity, post, profile, account }) => {
		const ctx = createLabelContext({
			preferences: hideCustom,
			definitions: [labelDefinition('custom', { blurs, severity })],
		});
		const profileUri = `at://${BOB}/app.bsky.actor.profile/self` as const;

		expect(summarizeDecision(moderateLabeledPost(ctx, 'custom'))).toEqual(post);
		expect(
			summarizeDecision(moderateLabeledProfile(ctx, 'bob.test', m.label({ val: 'custom', uri: profileUri }))),
		).toEqual(profile);
		expect(
			summarizeDecision(moderateLabeledProfile(ctx, 'bob.test', m.label({ val: 'custom', uri: BOB }))),
		).toEqual(account);
	});

	it.each([
		[true, 'always'],
		[false, 'always:adult'],
	] as const)(
		'covers adult-only content in both list and view (adult content enabled: %s)',
		(adultContentEnabled, cover) => {
			const ctx = createLabelContext({
				preferences: { ...hideCustom, adultContentEnabled },
				definitions: [labelDefinition('custom', { adultOnly: true })],
			});

			expect(summarizeDecision(moderateLabeledPost(ctx, 'custom'))).toEqual({
				content: { filter: true, cover },
			});
		},
	);

	// only the filters of a quoted post apply to the post quoting it, whichever covers and badges it has
	it.each<[target: string, uri: GenericUri, expected: DecisionSummary]>([
		['post', 'at://did:web:carla.test/app.bsky.feed.post/fake', { content: { filter: true } }],
		['profile', 'at://did:web:carla.test/app.bsky.actor.profile/self', {}],
		['account', 'did:web:carla.test', { content: { filter: true }, profile: { filter: true } }],
	])('downgrades a label on a quoted %s', (target, uri, expected) => {
		const ctx = createLabelContext({
			preferences: hideCustom,
			definitions: [labelDefinition('custom')],
		});
		const labels = [m.label({ val: 'custom', uri })];

		const post = m.postView({
			record: m.post({ text: 'quoting' }),
			author: m.profileView({ handle: 'bob.test' }),
			embed: m.embedRecordView({
				record: m.post({ text: 'quoted' }),
				labels: target === 'post' ? labels : undefined,
				author: m.profileView({ handle: 'carla.test', labels: target === 'post' ? undefined : labels }),
			}),
		});

		expect(summarizeDecision(moderatePost(post, ctx))).toEqual(expected);
	});
});

// #endregion

// #region evaluation rules: sources, overrides, self-labels, priorities, exp/neg

const day = (date: number) => `2026-01-0${date}T00:00:00.000Z`;
const porn = (cts: string) => postLabel('porn', { cts });
const notPorn = (cts: string) => postLabel('porn', { cts, neg: true });

describe('withLabels evaluation rules', () => {
	it('keeps adult built-in labels defaulting to warn with AdultOnly flag', () => {
		for (const id of ['porn', 'sexual', 'graphic-media', 'nudity']) {
			expect(BUILTIN_LABELS[id]?.defaultPref).toBe('warn');
			expect(Boolean(BUILTIN_LABELS[id]!.flags & LabelFlags.AdultOnly)).toBe(true);
		}
		expect(BUILTIN_LABELS.gore).toBe(BUILTIN_LABELS['graphic-media']);
	});

	it('applies built-in gore alias using graphic-media preferences', () => {
		const ctx = createLabelContext({
			preferences: { global: { 'graphic-media': 'hide' } },
		});

		const decision = moderateLabeledPost(ctx, 'gore');
		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, media: true },
		});
	});

	it('prioritizes custom labeler definitions over built-ins, while protecting imperative !labels', () => {
		const ctx = createLabelContext({
			preferences: { global: { porn: 'warn' } },
			definitions: [
				labelDefinition('porn', { blurs: 'none', severity: 'inform' }),
				labelDefinition('!hide', { blurs: 'none', severity: 'inform' }),
			],
		});

		// custom definition overrides built-in 'porn' for this labeler
		const pornRes = moderateLabeledPost(ctx, 'porn');
		expect(summarizeDecision(pornRes)).toEqual({ content: { badge: 'inform' } });

		// imperative '!hide' cannot be overridden by custom definitions
		const hideRes = moderateLabeledPost(ctx, '!hide');
		expect(summarizeDecision(hideRes)).toEqual({ content: { filter: true, cover: 'always:forced' } });
	});

	it('respects custom label defaultSetting (hide, warn, ignore) and ignores invalid identifiers', () => {
		const ctx = createLabelContext({
			preferences: {
				labelers: { [LABELER]: { BadLabel: 'hide', 'bad/label': 'hide' } },
			},
			definitions: [
				labelDefinition('default-hide', { severity: 'inform', defaultSetting: 'hide' }),
				labelDefinition('default-warn', { severity: 'inform' }),
				labelDefinition('default-ignore', { severity: 'inform', defaultSetting: 'ignore' }),
				labelDefinition('BadLabel', { defaultSetting: 'hide' }),
				labelDefinition('bad/label', { defaultSetting: 'hide' }),
			],
		});

		expect(summarizeDecision(moderateLabeledPost(ctx, 'default-hide'))).toEqual({
			content: { filter: true, cover: 'list', badge: { view: 'inform' } },
		});

		expect(summarizeDecision(moderateLabeledPost(ctx, 'default-warn'))).toEqual({
			content: { cover: 'list', badge: { view: 'inform' } },
		});

		expect(moderateLabeledPost(ctx, 'default-ignore')).toHaveLength(0);

		expect(moderateLabeledPost(ctx, 'BadLabel', 'bad/label')).toHaveLength(0);
	});

	it('distinguishes labeler-applied vs self-applied sources, ignoring unsubscribed labelers and NoSelf self-labels', () => {
		const ctx = createLabelContext({
			preferences: {
				global: { porn: 'warn' },
				// bob is also a subscribed labeler with a different per-labeler override
				labelers: { [LABELER]: {}, [BOB]: { porn: 'hide' } },
			},
			definitions: [labelDefinition('spoiler', { severity: 'inform' })],
			definedBy: BOB,
		});

		// labeler-applied
		const labelerApplied = moderateLabeledProfile(
			ctx,
			'alice.test',
			m.label({ val: 'porn', uri: 'did:web:alice.test', src: LABELER }),
		)[0];
		expect(labelerApplied).toMatchObject({
			type: 'label',
			source: LABELER,
			subject: 'did:web:alice.test',
		});

		// self-applied uses global pref ('warn'), not per-labeler override ('hide'), even when owner is subscribed
		const selfApplied = moderateLabeledProfile(
			ctx,
			'bob.test',
			m.label({ val: 'porn', uri: BOB, src: BOB }),
		)[0];
		expect(selfApplied).toMatchObject({
			type: 'label',
			source: null,
			pref: 'warn',
			subject: BOB,
		});

		// unsubscribed labeler is ignored
		expect(
			moderateLabeledProfile(
				ctx,
				'alice.test',
				m.label({ val: 'porn', uri: 'did:web:alice.test', src: OTHER_LABELER }),
			),
		).toHaveLength(0);

		// built-in NoSelf (!hide, !warn) and custom labels (which have NoSelf) cannot be self-applied
		expect(
			moderateLabeledProfile(
				ctx,
				'bob.test',
				m.label({ val: '!hide', uri: BOB, src: BOB }),
				m.label({ val: '!warn', uri: BOB, src: BOB }),
				m.label({ val: 'spoiler', uri: BOB, src: BOB }),
			),
		).toHaveLength(0);
	});

	it('recognizes self-applied labels on a quoted post when the outer post is authored by viewer', () => {
		const ctx = createLabelContext({
			preferences: {
				global: { porn: 'hide' },
				labelers: {},
			},
		});

		// bob self-labeled his post with porn; self quotes bob.
		// isMe for the quote part is false (bob !== self), while isOwnSubject is true (outer post is self's).
		const post = m.postView({
			record: m.post({ text: 'my quote' }),
			author: m.profileView({ handle: 'self.test' }),
			embed: m.embedRecordView({
				record: m.post({ text: 'bobs post' }),
				author: m.profileView({ handle: 'bob.test' }),
				labels: [postLabel('porn', { src: BOB })],
			}),
		});

		const decision = moderatePost(post, ctx);
		expect(decision).toMatchObject([{ type: 'label', source: null }]);
		expect(summarizeDecision(decision)).toEqual({});
	});

	it('assigns priorities across Forced, Hide, WarnHigh, WarnMedium, and Inform levels', () => {
		const ctx = createLabelContext({
			preferences: { global: { porn: 'hide', sexual: 'warn' } },
			definitions: [
				labelDefinition('content-warn'),
				labelDefinition('adult-content', { severity: 'none', adultOnly: true }),
				labelDefinition('badge-only', { blurs: 'none', severity: 'inform' }),
			],
		});

		const priorityOf = (val: string) => moderateLabeledPost(ctx, val)[0]!.priority;

		expect(priorityOf('!hide')).toBe(ModerationPriority.Forced);
		expect(priorityOf('porn')).toBe(ModerationPriority.Hide);
		expect(priorityOf('!warn')).toBe(ModerationPriority.WarnHigh);
		expect(priorityOf('adult-content')).toBe(ModerationPriority.WarnHigh);
		expect(priorityOf('content-warn')).toBe(ModerationPriority.WarnMedium);
		expect(priorityOf('sexual')).toBe(ModerationPriority.WarnMedium);
		expect(priorityOf('badge-only')).toBe(ModerationPriority.Inform);
	});

	it('honors label expiry (exp), ignoring invalid exp timestamps', () => {
		const ctx = createLabelContext({
			preferences: { global: { porn: 'warn' } },
		});

		expect(moderateLabeledPost(ctx, postLabel('porn', { exp: '2000-01-01T00:00:00.000Z' }))).toHaveLength(0);
		expect(moderateLabeledPost(ctx, postLabel('porn', { exp: '2999-01-01T00:00:00.000Z' }))).toHaveLength(1);

		// unparseable exp is treated as non-expiring
		expect(moderateLabeledPost(ctx, postLabel('porn', { exp: 'not-a-date' }))).toHaveLength(1);
	});

	describe('negation', () => {
		it.each<[name: string, applies: boolean, labels: ComAtprotoLabelDefs.Label[]]>([
			['never applies on its own', false, [notPorn(day(1))]],
			['cancels an earlier label', false, [porn(day(1)), notPorn(day(2))]],
			['cancels a label of the same time that comes before it', false, [porn(day(1)), notPorn(day(1))]],
			['goes by array order if a timestamp is invalid', false, [porn('invalid'), notPorn(day(1))]],
			['does not cancel a newer label', true, [porn(day(3)), notPorn(day(1))]],
			['can be followed by a new label', true, [porn(day(1)), notPorn(day(2)), porn(day(3))]],
			[
				'does not cancel labels of other labelers',
				true,
				[porn(day(1)), { ...notPorn(day(2)), src: OTHER_LABELER }],
			],
			[
				'does not cancel labels of another value',
				true,
				[porn(day(1)), { ...notPorn(day(2)), val: 'sexual' }],
			],
		])('%s', (_name, applies, labels) => {
			const ctx = createLabelContext({
				preferences: { labelers: { [LABELER]: {}, [OTHER_LABELER]: {} } },
			});

			expect(moderateLabeledPost(ctx, ...labels)).toHaveLength(applies ? 1 : 0);
		});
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
		expect(labelDefinition('show-by-default', { severity: 'inform', defaultSetting: 'show' })).toMatchObject({
			defaultPref: 'ignore',
			blur: 'content',
			severity: 'inform',
			flags: LabelFlags.NoSelf,
		});

		expect(
			labelDefinition('future-blur', { blurs: 'future-surface', defaultSetting: 'bogus', adultOnly: true }),
		).toMatchObject({
			defaultPref: 'warn',
			blur: 'none',
			severity: 'none',
			flags: LabelFlags.NoSelf | LabelFlags.AdultOnly,
		});

		expect(labelDefinition('future-severity', { blurs: 'media', severity: 'future-severity' })).toMatchObject(
			{ blur: 'media', severity: 'none' },
		);
	});

	it('looks up definitions with built-ins protected from custom overrides and prototype keys guarded', () => {
		const customHide = labelDefinition('!hide', { blurs: 'none', severity: 'none' });
		const customSpoiler = labelDefinition('spoiler', { severity: 'inform' });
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
