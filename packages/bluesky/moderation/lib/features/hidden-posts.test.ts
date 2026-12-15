import type { ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import { createModerationContext, interpretHiddenPosts, moderatePost, withHiddenPosts } from '../index.ts';

describe('hidden posts', () => {
	const alice = m.profileView({ handle: 'alice.test' });
	const bob = m.profileView({ handle: 'bob.test' });
	const quotedUri = `at://${bob.did}/app.bsky.feed.post/quoted` as ResourceUri;

	const postQuotingBob = m.postView({
		record: m.post({ text: 'hello' }),
		author: alice,
		embed: m.embedRecordView({
			uri: quotedUri,
			record: m.post({ text: 'quoted' }),
			author: bob,
		}),
	});

	it('interprets hiddenPostsPref and hides matching top-level and quoted posts', () => {
		const uris = interpretHiddenPosts([{ $type: 'app.bsky.actor.defs#hiddenPostsPref', items: [quotedUri] }]);
		const ctx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withHiddenPosts(uris)],
		});

		const decision = moderatePost(postQuotingBob, ctx);
		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, cover: 'always' },
			profile: { filter: true },
		});
		expect(decision[0]).toMatchObject({ type: 'hidden', subject: quotedUri });
	});

	it('also hides viewer’s own posts when explicitly hidden', () => {
		const selfPost = m.postView({
			record: m.post({ text: 'my post' }),
			author: m.profileView({ handle: 'self.test' }),
		});
		const ctx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withHiddenPosts([selfPost.uri])],
		});

		const decision = moderatePost(selfPost, ctx);
		expect(decision).toMatchObject([{ type: 'hidden', subject: selfPost.uri }]);
	});

	it('does not hide when neither the post nor its quote is in the hidden set', () => {
		const ctx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withHiddenPosts([])],
		});

		expect(moderatePost(postQuotingBob, ctx)).toHaveLength(0);
	});
});
