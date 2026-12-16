import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type { AppBskyActorDefs, AppBskyEmbedExternal, AppBskyEmbedRecord } from '@atcute/bluesky';
import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from './_test-util/mock.ts';
import { summarizeDecision } from './_test-util/summarize.ts';
import {
	KeywordFilterFlags,
	type ModerationFeature,
	type SubjectKind,
	createKeywordPattern,
	createModerationContext,
	moderateExternalView,
	moderateFeedGenerator,
	moderateList,
	moderateNotification,
	moderatePost,
	moderateProfile,
	moderateRecord,
	moderateStarterPack,
	moderateStatus,
	withHiddenPosts,
	withKeywordFilters,
	withLabels,
	withRelationships,
} from './index.ts';

const LABELER: Did = m.FAKE_LABELER_DID;
const OWNER: Did = 'did:web:bob.test';
const VIEWER: Did = 'did:web:alice.test';

const makeContext = (viewerDid: Did | undefined = VIEWER) => {
	return createModerationContext({
		viewerDid,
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
};

const externalLabel = (val: string, src: Did): ComAtprotoLabelDefs.Label => {
	return m.label({ val, uri: 'https://example.com/article', src });
};

const docRef = (repo: string) => {
	return m.strongRef({ uri: `at://${repo}/site.standard.document/article` });
};

const makeExternalView = (
	extra: Partial<
		Pick<AppBskyEmbedExternal.ViewExternal, 'labels' | 'associatedRefs' | 'associatedProfiles'>
	> = {},
): AppBskyEmbedExternal.ViewExternal => {
	return m.externalEmbedView({
		uri: 'https://example.com/article',
		title: 'Example article',
		description: 'An example article',
		...extra,
	}).external;
};

describe('moderateExternalView', () => {
	it('produces no causes when the view has no labels or matching profiles', () => {
		expect(moderateExternalView(makeExternalView(), makeContext())).toHaveLength(0);
	});

	it('evaluates media and content labels from subscribed labelers and ignores unsubscribed ones', () => {
		const ctx = makeContext();

		expect(
			summarizeDecision(
				moderateExternalView(makeExternalView({ labels: [externalLabel('porn', LABELER)] }), ctx),
			),
		).toEqual({ content: { filter: true, media: true } });

		expect(
			summarizeDecision(
				moderateExternalView(makeExternalView({ labels: [externalLabel('!warn', LABELER)] }), ctx),
			),
		).toEqual({ content: { cover: 'always' } });

		expect(
			moderateExternalView(
				makeExternalView({ labels: [externalLabel('porn', 'did:web:unknown.test')] }),
				ctx,
			),
		).toHaveLength(0);
	});

	it('applies self-labels from the first backing record owner and respects viewer ownership', () => {
		const view = makeExternalView({
			labels: [externalLabel('porn', OWNER)],
			associatedRefs: [docRef(OWNER)],
		});

		const asOther = moderateExternalView(view, makeContext(VIEWER));
		expect(asOther).toMatchObject([{ type: 'label', source: null }]);
		expect(summarizeDecision(asOther)).toEqual({ content: { filter: true, media: true } });

		const asOwner = moderateExternalView(view, makeContext(OWNER));
		expect(summarizeDecision(asOwner)).toEqual({ content: { media: true } });
	});

	it('moderates the matching owner profile in associatedProfiles when present', () => {
		const view = makeExternalView({
			associatedRefs: [docRef(OWNER)],
			associatedProfiles: [
				m.profileView({
					handle: 'bob.test',
					viewer: m.actorViewerState({ muted: true }),
				}),
			],
		});

		expect(moderateExternalView(view, makeContext())).toMatchObject([
			{ type: 'muted', subject: OWNER, source: { type: 'direct' } },
		]);
	});

	it('uses only the first canonical backing record for ownership and ignores handle-based URIs', () => {
		const ctx = makeContext();

		const multiRef = moderateExternalView(
			makeExternalView({
				labels: [externalLabel('porn', OWNER), externalLabel('porn', VIEWER)],
				associatedRefs: [docRef(OWNER), docRef(VIEWER)],
				associatedProfiles: [m.profileView({ handle: 'alice.test' })],
			}),
			ctx,
		);
		expect(multiRef).toMatchObject([{ type: 'label', label: { src: OWNER } }]);

		for (const associatedRefs of [undefined, []]) {
			const noRefs = moderateExternalView(
				makeExternalView({
					labels: [externalLabel('porn', OWNER)],
					associatedRefs,
					associatedProfiles: [m.profileView({ handle: 'bob.test' })],
				}),
				ctx,
			);
			expect(noRefs).toHaveLength(0);
		}

		const handleRef = moderateExternalView(
			makeExternalView({ labels: [externalLabel('porn', OWNER)], associatedRefs: [docRef('bob.test')] }),
			ctx,
		);
		expect(handleRef).toHaveLength(0);

		const signedOut = moderateExternalView(
			makeExternalView({ labels: [externalLabel('porn', LABELER)] }),
			makeContext(undefined),
		);
		expect(summarizeDecision(signedOut)).toEqual({ content: { filter: true, media: true } });
	});

	it('moderates livestream views', () => {
		const res = moderateExternalView(
			{
				$type: 'app.bsky.embed.external#viewLivestream',
				uri: 'https://example.com/live',
				title: 'Live',
				description: 'Stream',
				active: true,
				associatedRefs: [docRef(OWNER)],
				labels: [externalLabel('porn', LABELER)],
			},
			makeContext(),
		);

		expect(summarizeDecision(res)).toEqual({ content: { filter: true, media: true } });
	});
});

describe('moderateRecord', () => {
	const linkUri = `at://${OWNER}/app.bsky.actor.link/3m2lp5zsc7422` as ResourceUri;

	it('moderates ProfileLinkView directly, inferring owner from canonical URI', () => {
		const link: AppBskyActorDefs.ProfileLinkView = {
			uri: linkUri,
			cid: m.FAKE_CID,
			url: 'https://example.com',
			title: 'Example',
			labels: [m.label({ val: 'porn', uri: linkUri, src: OWNER })],
		};

		const asOther = moderateRecord(link, makeContext(VIEWER));
		expect(asOther).toMatchObject([{ type: 'label', source: null, subject: linkUri }]);
		expect(summarizeDecision(asOther)).toEqual({ content: { filter: true, media: true } });

		// viewer is not the owner, so a label from VIEWER without a subscription is ignored
		const fromStranger = moderateRecord(
			{ ...link, labels: [m.label({ val: 'porn', uri: linkUri, src: VIEWER })] },
			makeContext(VIEWER),
		);
		expect(fromStranger).toHaveLength(0);

		// when viewer is the owner, filters are relaxed
		const asOwner = moderateRecord(link, makeContext(OWNER));
		expect(summarizeDecision(asOwner)).toEqual({ content: { media: true } });
	});

	it('also moderates author when provided on RecordSubject', () => {
		const decision = moderateRecord(
			{
				uri: `at://${OWNER}/site.standard.document/1`,
				author: m.profileView({
					handle: 'bob.test',
					viewer: m.actorViewerState({ blocking: 'at://did:web:alice.test/app.bsky.graph.block/1' }),
				}),
			},
			makeContext(),
		);

		expect(decision).toMatchObject([{ type: 'blocking', subject: OWNER }]);
	});
});

describe('list, feed generator, starter pack, notification, and status subjects', () => {
	it('moderates ListView (with creator) and ListViewBasic (owner parsed from URI)', () => {
		const ctx = makeContext();
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});

		const full = moderateList(
			m.listView({
				creator: bob,
				name: 'List',
				labels: [m.label({ val: '!warn', uri: `at://${OWNER}/app.bsky.graph.list/fake` })],
			}),
			ctx,
		);
		expect(full.map((c) => c.type)).toEqual(['label', 'muted']);

		const basicUri = `at://${OWNER}/app.bsky.graph.list/basic` as ResourceUri;
		const basic = moderateList(
			m.listViewBasic({
				uri: basicUri,
				name: 'Basic',
				labels: [m.label({ val: 'porn', uri: basicUri, src: OWNER })],
			}),
			ctx,
		);
		expect(basic).toMatchObject([{ type: 'label', source: null, subject: basicUri }]);

		// non-canonical handle-based URI does not throw
		const handleUri = 'at://bob.test/app.bsky.graph.list/basic' as ResourceUri;
		const handleBasic = moderateList(
			m.listViewBasic({
				uri: handleUri,
				name: 'Handle Basic',
				labels: [m.label({ val: '!warn', uri: handleUri })],
			}),
			ctx,
		);
		expect(handleBasic).toMatchObject([{ type: 'label', subject: handleUri }]);
	});

	it('moderates feed generators, starter packs, notifications, and live statuses', () => {
		const ctx = makeContext();
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});

		const feed = moderateFeedGenerator(
			m.feedGeneratorView({
				creator: bob,
				displayName: 'Feed',
				labels: [m.label({ val: '!warn', uri: `at://${OWNER}/app.bsky.feed.generator/fake` })],
			}),
			ctx,
		);
		expect(feed.map((c) => c.type)).toEqual(['label', 'muted']);

		const pack = moderateStarterPack(
			m.starterPackViewBasic({
				creator: bob,
				name: 'Pack',
				labels: [m.label({ val: '!warn', uri: `at://${OWNER}/app.bsky.graph.starterpack/fake` })],
			}),
			ctx,
		);
		expect(pack.map((c) => c.type)).toEqual(['label', 'muted']);

		const notif = moderateNotification(
			m.replyNotification({
				author: bob,
				record: m.post({ text: 'reply' }),
				labels: [m.label({ val: '!warn', uri: `at://${OWNER}/app.bsky.feed.post/fake` })],
			}),
			ctx,
		);
		expect(notif.map((c) => c.type)).toEqual(['label', 'muted']);

		const status = moderateStatus(
			{
				...bob,
				status: {
					status: 'app.bsky.actor.status#live',
					record: {},
					labels: [m.label({ val: '!warn', uri: `at://${OWNER}/app.bsky.actor.status/self` })],
				},
			},
			ctx,
		);
		expect(status.map((c) => c.type)).toEqual(['label', 'muted']);
	});

	it('moderates quoted post ViewRecord directly with full post hooks and nested quote downgrading', () => {
		const quotedUri = `at://${OWNER}/app.bsky.feed.post/quoted` as ResourceUri;
		const nestedAuthor = m.profileView({
			handle: 'carla.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const quoteAuthor = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});

		const viewRecord: AppBskyEmbedRecord.ViewRecord = {
			$type: 'app.bsky.embed.record#viewRecord',
			uri: quotedUri,
			cid: m.FAKE_CID,
			author: quoteAuthor,
			value: m.post({ text: 'big spoilers here' }),
			embeds: [
				m.embedRecordView({
					record: m.post({ text: 'inner' }),
					author: nestedAuthor,
				}),
			],
			labels: [m.label({ val: '!warn', uri: quotedUri })],
			indexedAt: m.FAKE_TIMESTAMP,
		};

		let postHookSawUri: string | undefined;
		const ctx = createModerationContext({
			viewerDid: VIEWER,
			features: [
				withLabels({
					preferences: { adultContentEnabled: false, labelers: { [LABELER]: {} } },
				}),
				withRelationships(),
				withHiddenPosts([quotedUri]),
				withKeywordFilters([
					{
						pattern: createKeywordPattern({ value: 'spoilers', whole: true }),
						flags: KeywordFilterFlags.ApplyContent,
					},
				]),
				{
					post(post) {
						postHookSawUri = post.uri;
					},
				},
			],
		});

		const decision = moderatePost(viewRecord, ctx);
		expect(postHookSawUri).toBe(quotedUri);
		expect(decision.map((c) => `${c.type}${c.downgraded ? ':dg' : ''}`)).toEqual([
			'label',
			'hidden',
			'muted-keyword',
			'muted',
			'muted:dg',
		]);
		expect(decision.find((c) => c.downgraded)).toMatchObject({
			type: 'muted',
			subject: nestedAuthor.did,
		});
	});

	it('invokes every subject hook with its matching subjectKind', () => {
		const events: [string, SubjectKind][] = [];
		const tracker: ModerationFeature = {
			account(_a, scope) {
				events.push(['account', scope.subjectKind]);
			},
			post(_p, scope) {
				events.push(['post', scope.subjectKind]);
			},
			list(_l, scope) {
				events.push(['list', scope.subjectKind]);
			},
			feedGenerator(_f, scope) {
				events.push(['feedGenerator', scope.subjectKind]);
			},
			starterPack(_p, scope) {
				events.push(['starterPack', scope.subjectKind]);
			},
			notification(_n, scope) {
				events.push(['notification', scope.subjectKind]);
			},
			externalView(_v, scope) {
				events.push(['externalView', scope.subjectKind]);
			},
			status(_s, scope) {
				events.push(['status', scope.subjectKind]);
			},
			record(_r, scope) {
				events.push(['record', scope.subjectKind]);
			},
		};

		const ctx = createModerationContext({ viewerDid: VIEWER, features: [tracker] });
		const bob = m.profileView({ handle: 'bob.test' });

		moderateProfile(bob, ctx);
		moderatePost(m.postView({ record: m.post({ text: 'hi' }), author: bob }), ctx);
		moderateList(m.listViewBasic({ name: 'list' }), ctx);
		moderateFeedGenerator(m.feedGeneratorView({ creator: bob, displayName: 'feed' }), ctx);
		moderateStarterPack(m.starterPackViewBasic({ creator: bob, name: 'pack' }), ctx);
		moderateNotification(m.replyNotification({ author: bob, record: m.post({ text: 'hi' }) }), ctx);
		moderateExternalView(m.externalEmbedView({ title: 'ext' }).external, ctx);
		moderateStatus({ ...bob }, ctx);
		moderateRecord({ uri: `at://${OWNER}/site.standard.document/1` }, ctx);

		expect(events).toEqual([
			['account', 'profile'],
			['post', 'post'],
			['account', 'post'],
			['list', 'list'],
			['feedGenerator', 'feed-generator'],
			['account', 'feed-generator'],
			['starterPack', 'starter-pack'],
			['account', 'starter-pack'],
			['notification', 'notification'],
			['account', 'notification'],
			['externalView', 'external-view'],
			['status', 'status'],
			['account', 'status'],
			['record', 'record'],
		]);
	});
});
