import type { AppBskyEmbedRecord } from '@atcute/bluesky';
import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import {
	KeywordFilterFlags,
	createKeywordPattern,
	createModerationContext,
	moderatePost,
	withHiddenPosts,
	withKeywordFilters,
	withLabels,
	withRelationships,
} from '../index.ts';

const LABELER: Did = m.FAKE_LABELER_DID;
const VIEWER: Did = 'did:web:alice.test';
const BOB: Did = 'did:web:bob.test';
const CARLA: Did = 'did:web:carla.test';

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

describe('moderatePost', () => {
	it('combines post labels, author account/profile labels, and author relationships', () => {
		const postUri: ResourceUri = `at://${BOB}/app.bsky.feed.post/1`;
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
			labels: [
				m.label({ val: '!warn', uri: BOB }),
				m.label({ val: 'porn', uri: `at://${BOB}/app.bsky.actor.profile/self` }),
			],
		});

		const decision = moderatePost(
			m.postView({
				uri: postUri,
				record: m.post({ text: 'hello' }),
				author: bob,
				labels: [m.label({ val: 'porn', uri: postUri })],
			}),
			makeContext(),
		);

		expect(decision).toMatchObject([
			{ type: 'label', target: 'content', subject: postUri, downgraded: false },
			{ type: 'muted', subject: BOB, downgraded: false },
			{ type: 'label', target: 'account', subject: BOB, downgraded: false },
			{
				type: 'label',
				target: 'profile',
				subject: `at://${BOB}/app.bsky.actor.profile/self`,
				downgraded: false,
			},
		]);
	});

	it('downgrades quoted post labels and quoted author causes inside both record and recordWithMedia embeds', () => {
		const quotedUri: ResourceUri = `at://${CARLA}/app.bsky.feed.post/quoted`;
		const bob = m.profileView({ handle: 'bob.test' });
		const carla = m.profileView({
			handle: 'carla.test',
			viewer: m.actorViewerState({ muted: true }),
			labels: [m.label({ val: '!hide', uri: CARLA })],
		});

		const quoteEmbed = m.embedRecordView({
			uri: quotedUri,
			record: m.post({ text: 'quoted' }),
			author: carla,
			labels: [m.label({ val: 'porn', uri: quotedUri })],
		});

		const directQuote = m.postView({
			record: m.post({ text: 'quoting' }),
			author: bob,
			embed: quoteEmbed,
		});
		const recordWithMediaQuote = m.postView({
			record: m.post({ text: 'quoting with image' }),
			author: bob,
			embed: m.embedRecordWithMediaView({
				record: quoteEmbed,
				media: m.imagesEmbedView({ alts: ['photo'] }),
			}),
		});

		for (const post of [directQuote, recordWithMediaQuote]) {
			const decision = moderatePost(post, makeContext());
			expect(decision).toMatchObject([
				{ type: 'label', target: 'content', subject: quotedUri, downgraded: true },
				{ type: 'muted', subject: CARLA, downgraded: true },
				{ type: 'label', target: 'account', subject: CARLA, downgraded: true },
			]);
			expect(summarizeDecision(decision)).toEqual({
				content: { filter: true },
				profile: { filter: true },
			});
		}
	});

	it('downgrades blocked quote author causes and ignores detached / not-found quote embeds', () => {
		const bob = m.profileView({ handle: 'bob.test' });
		const ctx = makeContext();

		const blockedQuote = m.postView({
			record: m.post({ text: 'quoting blocked' }),
			author: bob,
			embed: m.embedRecordBlockedView({
				did: CARLA,
				viewer: m.actorViewerState({ blocking: `at://${VIEWER}/app.bsky.graph.block/1` }),
			}),
		});
		expect(moderatePost(blockedQuote, ctx)).toMatchObject([
			{ type: 'blocking', subject: CARLA, downgraded: true },
		]);

		const detachedQuote = m.postView({
			record: m.post({ text: 'detached' }),
			author: bob,
			embed: m.embedRecordDetachedView({ uri: `at://${CARLA}/app.bsky.feed.post/1` }),
		});
		const notFoundQuote = m.postView({
			record: m.post({ text: 'not found' }),
			author: bob,
			embed: m.embedRecordNotFoundView({ uri: `at://${CARLA}/app.bsky.feed.post/1` }),
		});
		expect(moderatePost(detachedQuote, ctx)).toHaveLength(0);
		expect(moderatePost(notFoundQuote, ctx)).toHaveLength(0);
	});

	it('distinguishes isMe and isOwnSubject for quoted posts in both ownership directions', () => {
		const seen: Array<{ where: string; isMe: boolean; isOwnSubject: boolean }> = [];
		const ctx = createModerationContext({
			viewerDid: VIEWER,
			features: [
				{
					account(account, scope) {
						seen.push({ where: account.did, isMe: scope.isMe, isOwnSubject: scope.isOwnSubject });
					},
				},
			],
		});

		const alice = m.profileView({ handle: 'alice.test' });
		const bob = m.profileView({ handle: 'bob.test' });

		// viewer quotes bob: outer is (isMe=true, isOwnSubject=true), quote is (isMe=false, isOwnSubject=true)
		moderatePost(
			m.postView({
				record: m.post({ text: 'my quote' }),
				author: alice,
				embed: m.embedRecordView({ record: m.post({ text: 'bob' }), author: bob }),
			}),
			ctx,
		);

		// bob quotes viewer: outer is (isMe=false, isOwnSubject=false), quote is (isMe=true, isOwnSubject=false)
		moderatePost(
			m.postView({
				record: m.post({ text: 'bobs quote' }),
				author: bob,
				embed: m.embedRecordView({ record: m.post({ text: 'mine' }), author: alice }),
			}),
			ctx,
		);

		expect(seen).toEqual([
			{ where: VIEWER, isMe: true, isOwnSubject: true },
			{ where: BOB, isMe: false, isOwnSubject: true },
			{ where: BOB, isMe: false, isOwnSubject: false },
			{ where: VIEWER, isMe: true, isOwnSubject: false },
		]);
	});

	it('moderates quoted post ViewRecord directly with full post hooks, nested quote downgrading, and self-ownership', () => {
		const quotedUri: ResourceUri = `at://${BOB}/app.bsky.feed.post/quoted`;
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
		const makeFullCtx = (viewerDid: Did) =>
			createModerationContext({
				viewerDid,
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

		const decision = moderatePost(viewRecord, makeFullCtx(VIEWER));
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

		// when moderated as the ViewRecord's own author, keyword filter and relationship mutes are suppressed
		const ownDecision = moderatePost(viewRecord, makeFullCtx(BOB));
		expect(ownDecision.map((c) => c.type)).toEqual(['label', 'hidden']);
	});
});
