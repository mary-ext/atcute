import type { AppBskyActorDefs } from '@atcute/bluesky';
import type { ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import {
	ModerationPriority,
	createModerationContext,
	interpretHiddenPosts,
	moderatePost,
	withHiddenPosts,
} from '../index.ts';

describe('interpretHiddenPosts', () => {
	it('extracts a copy of items from hiddenPostsPref and returns empty array when absent', () => {
		const items: ResourceUri[] = ['at://did:web:bob.test/app.bsky.feed.post/1'];
		const prefs: AppBskyActorDefs.Preferences = [
			{ $type: 'app.bsky.actor.defs#adultContentPref', enabled: true },
			{ $type: 'app.bsky.actor.defs#hiddenPostsPref', items },
		];

		const extracted = interpretHiddenPosts(prefs);
		expect(extracted).toEqual(items);
		expect(extracted).not.toBe(items);

		expect(interpretHiddenPosts([])).toEqual([]);
		expect(interpretHiddenPosts([{ $type: 'app.bsky.actor.defs#adultContentPref', enabled: false }])).toEqual(
			[],
		);
	});
});

const makeCtx = (uris: Iterable<ResourceUri>) => {
	return createModerationContext({
		viewerDid: 'did:web:self.test',
		features: [withHiddenPosts(uris)],
	});
};

describe('withHiddenPosts', () => {
	const alice = m.profileView({ handle: 'alice.test' });
	const bob = m.profileView({ handle: 'bob.test' });
	const postUri = `at://${alice.did}/app.bsky.feed.post/outer` as ResourceUri;
	const quotedUri = `at://${bob.did}/app.bsky.feed.post/quoted` as ResourceUri;

	it('returns an inert feature when given an empty iterable', () => {
		const feature = withHiddenPosts([]);
		expect(Object.keys(feature)).toEqual([]);

		const post = m.postView({ uri: postUri, record: m.post({ text: 'hello' }), author: alice });
		expect(moderatePost(post, makeCtx([]))).toHaveLength(0);
	});

	it('hides a matching top-level post with Mute priority and accepts a Set directly', () => {
		const post = m.postView({ uri: postUri, record: m.post({ text: 'hello' }), author: alice });
		const decision = moderatePost(post, makeCtx(new Set([postUri])));

		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, cover: 'always' },
			profile: { filter: true },
		});
		expect(decision).toMatchObject([
			{
				type: 'hidden',
				subject: postUri,
				priority: ModerationPriority.Mute,
				noOverride: false,
				downgraded: false,
			},
		]);
	});

	it('hides posts quoting a hidden post across viewRecord, viewBlocked, viewDetached, viewNotFound, and recordWithMedia', () => {
		const ctx = makeCtx([quotedUri]);

		const embeds = [
			m.embedRecordView({ uri: quotedUri, record: m.post({ text: 'quoted' }), author: bob }),
			m.embedRecordBlockedView({ uri: quotedUri, did: bob.did }),
			m.embedRecordDetachedView({ uri: quotedUri }),
			m.embedRecordNotFoundView({ uri: quotedUri }),
			m.embedRecordWithMediaView({
				record: m.embedRecordView({ uri: quotedUri, record: m.post({ text: 'quoted' }), author: bob }),
				media: m.imagesEmbedView({ alts: ['photo'] }),
			}),
		];

		for (const embed of embeds) {
			const post = m.postView({ uri: postUri, record: m.post({ text: 'hello' }), author: alice, embed });
			const decision = moderatePost(post, ctx);
			expect(decision).toMatchObject([{ type: 'hidden', subject: quotedUri }]);
			expect(summarizeDecision(decision)).toEqual({
				content: { filter: true, cover: 'always' },
				profile: { filter: true },
			});
		}
	});

	it('prefers the top-level post URI when both the post and its quoted post are hidden', () => {
		const post = m.postView({
			uri: postUri,
			record: m.post({ text: 'hello' }),
			author: alice,
			embed: m.embedRecordView({ uri: quotedUri, record: m.post({ text: 'quoted' }), author: bob }),
		});

		const decision = moderatePost(post, makeCtx([postUri, quotedUri]));
		expect(decision).toHaveLength(1);
		expect(decision[0]).toMatchObject({ type: 'hidden', subject: postUri });
	});

	it('ignores non-post record embeds even if their URI is in the hidden set', () => {
		const feedUri = `at://${bob.did}/app.bsky.feed.generator/fake` as ResourceUri;
		const post = m.postView({
			uri: postUri,
			record: m.post({ text: 'hello' }),
			author: alice,
			embed: {
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.feed.defs#generatorView',
					...m.feedGeneratorView({ uri: feedUri, creator: bob, displayName: 'Feed' }),
				},
			},
		});

		expect(moderatePost(post, makeCtx([feedUri]))).toHaveLength(0);
	});

	it('also hides the viewer’s own posts when explicitly hidden', () => {
		const selfPost = m.postView({
			record: m.post({ text: 'my post' }),
			author: m.profileView({ handle: 'self.test' }),
		});

		const decision = moderatePost(selfPost, makeCtx([selfPost.uri]));
		expect(decision).toMatchObject([{ type: 'hidden', subject: selfPost.uri }]);
	});
});
