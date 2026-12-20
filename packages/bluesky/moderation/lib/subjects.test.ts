import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from './_test-util/mock.ts';
import { summarizeDecision } from './_test-util/summarize.ts';
import {
	type ModerationFeature,
	type SubjectKind,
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

describe('moderateProfile', () => {
	it('partitions account and profile labels and combines them with relationships', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
			labels: [
				m.label({ val: '!warn', uri: OWNER }),
				m.label({ val: 'porn', uri: `at://${OWNER}/app.bsky.actor.profile/self` }),
			],
		});

		const decision = moderateProfile(bob, makeContext());
		expect(decision).toMatchObject([
			{ type: 'muted', subject: OWNER },
			{ type: 'label', target: 'account', subject: OWNER },
			{ type: 'label', target: 'profile', subject: `at://${OWNER}/app.bsky.actor.profile/self` },
		]);
	});
});

describe('moderateList', () => {
	it('moderates ListView with creator labels and relationships', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
			labels: [m.label({ val: 'porn', uri: OWNER })],
		});
		const listUri: ResourceUri = `at://${OWNER}/app.bsky.graph.list/fake`;

		const decision = moderateList(
			m.listView({
				uri: listUri,
				creator: bob,
				name: 'List',
				labels: [m.label({ val: '!warn', uri: listUri })],
			}),
			makeContext(),
		);
		expect(decision).toMatchObject([
			{ type: 'label', target: 'content', subject: listUri },
			{ type: 'muted', subject: OWNER },
			{ type: 'label', target: 'account', subject: OWNER },
		]);
	});

	it('moderates ListViewBasic by inferring owner from canonical URI and handles non-canonical URIs safely', () => {
		const basicUri: ResourceUri = `at://${OWNER}/app.bsky.graph.list/basic`;
		const basic = m.listViewBasic({
			uri: basicUri,
			name: 'Basic',
			labels: [m.label({ val: 'porn', uri: basicUri, src: OWNER })],
		});

		const asOther = moderateList(basic, makeContext(VIEWER));
		expect(asOther).toMatchObject([{ type: 'label', source: null, subject: basicUri }]);
		expect(summarizeDecision(asOther)).toEqual({ content: { filter: true, media: true } });

		// viewer owns the canonical ListViewBasic, so filtering is relaxed
		const asOwner = moderateList(basic, makeContext(OWNER));
		expect(summarizeDecision(asOwner)).toEqual({ content: { media: true } });

		// non-canonical handle-based URI does not throw or infer owner
		const handleUri = 'at://bob.test/app.bsky.graph.list/basic' as ResourceUri;
		const handleBasic = moderateList(
			m.listViewBasic({
				uri: handleUri,
				name: 'Handle Basic',
				labels: [
					m.label({ val: '!warn', uri: handleUri, src: LABELER }),
					m.label({ val: 'porn', uri: handleUri, src: OWNER }),
				],
			}),
			makeContext(),
		);
		expect(handleBasic).toMatchObject([{ type: 'label', source: LABELER, subject: handleUri }]);
	});
});

describe('moderateFeedGenerator, moderateStarterPack, moderateNotification, and moderateStatus', () => {
	const bob = m.profileView({
		handle: 'bob.test',
		viewer: m.actorViewerState({ muted: true }),
	});

	it('moderates feed generators, their creators, and self-applied labels', () => {
		const uri: ResourceUri = `at://${OWNER}/app.bsky.feed.generator/fake`;
		const feed = m.feedGeneratorView({
			uri,
			creator: bob,
			displayName: 'Feed',
			labels: [m.label({ val: 'porn', uri, src: OWNER })],
		});

		const asOther = moderateFeedGenerator(feed, makeContext(VIEWER));
		expect(asOther).toMatchObject([
			{ type: 'label', target: 'content', source: null, subject: uri },
			{ type: 'muted', subject: OWNER },
		]);

		const asOwner = moderateFeedGenerator(feed, makeContext(OWNER));
		expect(asOwner).toMatchObject([{ type: 'label', target: 'content', source: null, subject: uri }]);
		expect(summarizeDecision(asOwner)).toEqual({ content: { media: true } });
	});

	it('moderates both StarterPackViewBasic and StarterPackView', () => {
		const uri: ResourceUri = `at://${OWNER}/app.bsky.graph.starterpack/fake`;
		const labels = [m.label({ val: '!warn', uri })];

		const basic = moderateStarterPack(
			m.starterPackViewBasic({ uri, creator: bob, name: 'Pack', labels }),
			makeContext(),
		);
		const full = moderateStarterPack(
			m.starterPackView({ uri, creator: bob, name: 'Pack', labels }),
			makeContext(),
		);

		expect(basic.map((c) => c.type)).toEqual(['label', 'muted']);
		expect(full.map((c) => c.type)).toEqual(['label', 'muted']);
	});

	it('moderates notifications and their authors', () => {
		const decision = moderateNotification(
			m.replyNotification({
				author: bob,
				record: m.post({ text: 'reply' }),
				labels: [m.label({ val: '!warn', uri: `at://${OWNER}/app.bsky.feed.post/fake` })],
			}),
			makeContext(),
		);

		expect(decision.map((c) => c.type)).toEqual(['label', 'muted']);
	});

	it('moderates live statuses both with and without status present', () => {
		const withStatus = moderateStatus(
			{
				...bob,
				status: {
					status: 'app.bsky.actor.status#live',
					record: {},
					labels: [m.label({ val: 'porn', uri: `at://${OWNER}/app.bsky.actor.status/self`, src: OWNER })],
				},
			},
			makeContext(),
		);
		expect(withStatus).toMatchObject([
			{ type: 'label', target: 'content', source: null },
			{ type: 'muted', subject: OWNER },
		]);

		const withoutStatus = moderateStatus({ ...bob }, makeContext());
		expect(withoutStatus).toMatchObject([{ type: 'muted', subject: OWNER }]);
	});
});

describe('subject hook dispatch', () => {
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
