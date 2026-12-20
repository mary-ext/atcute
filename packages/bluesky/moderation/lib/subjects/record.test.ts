import type { AppBskyActorDefs } from '@atcute/bluesky';
import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import {
	type LabelPreference,
	createModerationContext,
	interpretLabelValueDefinition,
	moderateRecord,
	withLabels,
	withRelationships,
} from '../index.ts';

const LABELER: Did = m.FAKE_LABELER_DID;
const OWNER: Did = 'did:web:bob.test';
const VIEWER: Did = 'did:web:alice.test';
const LINK_URI: ResourceUri = `at://${OWNER}/app.bsky.actor.link/3m2lp5zsc7422`;

const makeContext = ({
	viewerDid = VIEWER,
	adultContentEnabled = true,
	global = { porn: 'hide' },
	labelerPrefs = {},
}: {
	viewerDid?: Did;
	adultContentEnabled?: boolean;
	global?: Record<string, LabelPreference>;
	labelerPrefs?: Record<string, LabelPreference>;
} = {}) => {
	const customDef = interpretLabelValueDefinition({
		identifier: 'custom',
		blurs: 'content',
		severity: 'alert',
		defaultSetting: 'warn',
		locales: [],
	});

	return createModerationContext({
		viewerDid,
		features: [
			withLabels({
				preferences: {
					adultContentEnabled,
					global,
					labelers: { [LABELER]: labelerPrefs },
				},
				definitions: { [LABELER]: { custom: customDef } },
			}),
			withRelationships(),
		],
	});
};

const makeLink = (
	overrides: Partial<AppBskyActorDefs.ProfileLinkView> = {},
): AppBskyActorDefs.ProfileLinkView => ({
	uri: LINK_URI,
	cid: m.FAKE_CID,
	url: 'https://example.com/destination',
	title: 'Example',
	...overrides,
});

describe('moderateRecord', () => {
	it('produces no causes when labels are undefined or empty', () => {
		const ctx = makeContext();
		expect(moderateRecord(makeLink({ labels: undefined }), ctx)).toHaveLength(0);
		expect(moderateRecord(makeLink({ labels: [] }), ctx)).toHaveLength(0);
	});

	it('evaluates content, media, and custom labels from subscribed labelers without affecting profile surfaces', () => {
		const ctx = makeContext();

		const warnRes = moderateRecord(makeLink({ labels: [m.label({ val: '!warn', uri: LINK_URI })] }), ctx);
		expect(warnRes).toMatchObject([{ type: 'label', target: 'content', source: LABELER, subject: LINK_URI }]);
		expect(summarizeDecision(warnRes)).toEqual({ content: { cover: 'always' } });

		const mediaRes = moderateRecord(makeLink({ labels: [m.label({ val: 'porn', uri: LINK_URI })] }), ctx);
		expect(summarizeDecision(mediaRes)).toEqual({ content: { filter: true, media: true } });

		const customRes = moderateRecord(makeLink({ labels: [m.label({ val: 'custom', uri: LINK_URI })] }), ctx);
		expect(summarizeDecision(customRes)).toEqual({ content: { cover: 'list', badge: { view: 'alert' } } });

		// unsubscribed labeler is ignored
		expect(
			moderateRecord(
				makeLink({ labels: [m.label({ val: 'porn', uri: LINK_URI, src: 'did:web:unknown.test' })] }),
				ctx,
			),
		).toHaveLength(0);
	});

	it('infers ownership from canonical record URIs for self-labels and viewer ownership relaxation', () => {
		const selfLabeled = makeLink({
			url: `https://example.com/${VIEWER}`,
			labels: [m.label({ val: 'porn', uri: LINK_URI, src: OWNER })],
		});

		const asOther = moderateRecord(selfLabeled, makeContext({ viewerDid: VIEWER }));
		expect(asOther).toMatchObject([{ type: 'label', source: null, subject: LINK_URI }]);
		expect(summarizeDecision(asOther)).toEqual({ content: { filter: true, media: true } });

		// viewer is not the record owner, so an unsubscribed label from VIEWER is ignored
		const fromStranger = moderateRecord(
			makeLink({ labels: [m.label({ val: 'porn', uri: LINK_URI, src: VIEWER })] }),
			makeContext({ viewerDid: VIEWER }),
		);
		expect(fromStranger).toHaveLength(0);

		// when viewer owns the record, list filters and noOverride are relaxed
		const asOwner = moderateRecord(
			selfLabeled,
			makeContext({ viewerDid: OWNER, adultContentEnabled: false }),
		);
		expect(summarizeDecision(asOwner)).toEqual({ content: { media: true } });
	});

	it('handles non-canonical handle-based record URIs without inferring an owner or throwing', () => {
		const handleUri = 'at://bob.test/app.bsky.actor.link/3m2lp5zsc7422' as ResourceUri;
		const decision = moderateRecord(
			makeLink({
				uri: handleUri,
				labels: [
					m.label({ val: 'porn', uri: handleUri, src: LABELER }),
					m.label({ val: 'porn', uri: handleUri, src: OWNER }),
				],
			}),
			makeContext(),
		);

		expect(decision).toMatchObject([{ type: 'label', source: LABELER, subject: handleUri }]);
		expect(summarizeDecision(decision)).toEqual({ content: { filter: true, media: true } });
	});

	it('honors global, per-labeler, and adult-disabled label preferences', () => {
		const link = makeLink({ labels: [m.label({ val: 'porn', uri: LINK_URI })] });

		expect(summarizeDecision(moderateRecord(link, makeContext({ global: { porn: 'warn' } })))).toEqual({
			content: { media: true },
		});
		expect(moderateRecord(link, makeContext({ global: { porn: 'ignore' } }))).toHaveLength(0);
		expect(
			moderateRecord(link, makeContext({ global: { porn: 'hide' }, labelerPrefs: { porn: 'ignore' } })),
		).toHaveLength(0);
		expect(
			summarizeDecision(
				moderateRecord(link, makeContext({ adultContentEnabled: false, global: { porn: 'ignore' } })),
			),
		).toEqual({ content: { filter: true, media: 'adult' } });
	});

	it('moderates explicit author account and profile when provided on RecordSubject', () => {
		const uri: ResourceUri = `at://${OWNER}/site.standard.document/1`;
		const decision = moderateRecord(
			{
				uri,
				labels: [m.label({ val: '!warn', uri })],
				author: m.profileView({
					handle: 'bob.test',
					viewer: m.actorViewerState({ blocking: `at://${VIEWER}/app.bsky.graph.block/1` }),
					labels: [m.label({ val: 'porn', uri: `at://${OWNER}/app.bsky.actor.profile/self` })],
				}),
			},
			makeContext(),
		);

		expect(decision).toMatchObject([
			{ type: 'label', target: 'content', subject: uri },
			{ type: 'blocking', subject: OWNER },
			{ type: 'label', target: 'profile', subject: `at://${OWNER}/app.bsky.actor.profile/self` },
		]);
	});
});
