import type { Did, ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from './_test-util/mock.ts';
import {
	type ModerationCause,
	type ModerationCauseBase,
	type ModerationFeature,
	ModerationPriority,
	createModerationContext,
	downgradeDecision,
	getCauseKey,
	getCoverKey,
	interpretLabelValueDefinition,
	isHidden,
	mergeCovers,
	moderateExternalView,
	moderatePost,
	resolveContent,
	resolveProfile,
	shouldFilter,
	withLabels,
	withRelationships,
} from './index.ts';

interface CustomReplyHiddenCause extends ModerationCauseBase {
	type: 'test-reply-hidden';
	source: Did;
}

declare module './index.ts' {
	interface ModerationCauseRegistry {
		'test-reply-hidden': CustomReplyHiddenCause;
	}
}

const LABELER: Did = m.FAKE_LABELER_DID;
const ALICE: Did = 'did:web:alice.test';
const BOB: Did = 'did:web:bob.test';

const withHiddenReply = (rootAuthor: Did, targetUri: ResourceUri): ModerationFeature => ({
	post(post, _scope, sink) {
		if (post.uri === targetUri) {
			sink({
				type: 'test-reply-hidden',
				subject: post.uri,
				priority: ModerationPriority.Mute,
				source: rootAuthor,
				effects: { content: { filter: true, cover: 'always', media: true } },
				noOverride: false,
				downgraded: false,
			});
		}
	},
});

const makeContext = (adultContentEnabled = true) => {
	const adultContentDef = interpretLabelValueDefinition({
		identifier: 'nsfw-text',
		blurs: 'content',
		severity: 'none',
		adultOnly: true,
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
				definitions: { [LABELER]: { 'nsfw-text': adultContentDef } },
			}),
			withRelationships(),
		],
	});
};

describe('mergeCovers and getCoverKey', () => {
	it('skips falsy entries, returns null when empty, and sorts merged causes by priority', () => {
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
			viewer: m.actorViewerState({ blocking: 'at://did:web:alice.test/app.bsky.graph.block/1' }),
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

	it('enforces forced > blocked > adult precedence on noOverride', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ blocking: 'at://did:web:alice.test/app.bsky.graph.block/1' }),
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
		expect(mergeCovers(adultOnly, blocked, forced)!.noOverride).toBe('forced');
		expect(mergeCovers(forced, adultOnly)!.noOverride).toBe('forced');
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

	it('produces stable per-cause keys across built-in and custom causes', () => {
		const postUri = `at://${BOB}/app.bsky.feed.post/fake` as ResourceUri;
		const bob = m.profileView({
			handle: 'bob.test',
			labels: [m.label({ val: '!warn', uri: BOB })],
			viewer: m.actorViewerState({
				muted: true,
				mutedByList: m.listViewBasic({ name: 'List A', uri: `at://${ALICE}/app.bsky.graph.list/a` }),
			}),
		});
		const post = m.postView({
			uri: postUri,
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: '!warn', uri: postUri })],
		});

		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [
				withLabels({ preferences: { adultContentEnabled: true, labelers: { [LABELER]: {} } } }),
				withRelationships(),
				withHiddenReply(ALICE, postUri),
			],
		});

		const decision1 = moderatePost(post, ctx);
		const decision2 = moderatePost(post, ctx);
		const keys1 = decision1.map(getCauseKey);
		const keys2 = decision2.map(getCauseKey);

		expect(keys1).toEqual(keys2);
		// distinct keys for same label value on post vs account, plus mute and custom cause
		expect(new Set(keys1).size).toBe(4);
	});
});

describe('isHidden, downgradeDecision, and custom features', () => {
	it('reports hidden when filtered or covered with noOverride', () => {
		const ctx = makeContext(true);
		const bob = m.profileView({ handle: 'bob.test' });

		const warnPost = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: '!warn', uri: `at://${BOB}/app.bsky.feed.post/fake` })],
		});
		const hidePost = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: '!hide', uri: `at://${BOB}/app.bsky.feed.post/fake` })],
		});

		expect(isHidden(resolveContent(moderatePost(warnPost, ctx), 'list'))).toBe(false);
		expect(isHidden(resolveContent(moderatePost(hidePost, ctx), 'list'))).toBe(true);
		expect(isHidden(resolveContent(moderatePost(hidePost, ctx), 'view'))).toBe(true);
	});

	it('downgradeDecision preserves list filtering while stripping covers and badges without mutating input', () => {
		const ctx = makeContext(true);
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const original = moderatePost(m.postView({ record: m.post({ text: 'hi' }), author: bob }), ctx);
		const downgraded = downgradeDecision(original);

		expect(original[0]!.downgraded).toBe(false);
		expect(downgraded[0]!.downgraded).toBe(true);

		expect(shouldFilter(downgraded, 'content')).toBe(true);
		expect(resolveContent(downgraded, 'list').cover).toBeNull();
		expect(resolveContent(downgraded, 'view').informs).toHaveLength(0);
		expect(resolveProfile(downgraded, 'view').alerts).toHaveLength(0);
	});

	it('supports custom features with module-augmented cause narrowing and reference dedupe in mergeCovers', () => {
		const post = m.postView({
			record: m.post({ text: 'reply' }),
			author: m.profileView({ handle: 'bob.test' }),
		});
		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [withHiddenReply(ALICE, post.uri)],
		});

		const decision = moderatePost(post, ctx);
		const view = resolveContent(decision, 'view');
		const merged = mergeCovers(view.cover, view.media)!;

		expect(merged.causes).toHaveLength(1);

		const cause: ModerationCause = merged.causes[0];
		expect(cause.type).toBe('test-reply-hidden');
		if (cause.type === 'test-reply-hidden') {
			expect(cause.source).toBe(ALICE);
			expect(cause.subject).toBe(post.uri);
		}
	});
});
