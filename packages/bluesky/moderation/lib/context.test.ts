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
	mergeCovers,
	moderateExternalView,
	moderatePost,
	moderateProfile,
	resolveContent,
	resolveProfile,
	shouldFilter,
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

describe('createModerationContext', () => {
	it('copies the features array so subsequent mutations do not affect the context', () => {
		const calls: string[] = [];
		const features: ModerationFeature[] = [
			{
				account() {
					calls.push('initial');
				},
			},
		];

		const ctx = createModerationContext({ viewerDid: ALICE, features });
		features.push({
			account() {
				calls.push('mutated');
			},
		});

		moderateProfile(m.profileView({ handle: 'bob.test' }), ctx);
		expect(calls).toEqual(['initial']);
		expect(ctx.features).toHaveLength(1);
	});

	it('never treats ownerless subjects as viewer-owned when signed out', () => {
		const seen: Array<{ isMe: boolean; isOwnSubject: boolean; hasOwner: boolean }> = [];
		const ctx = createModerationContext({
			features: [
				{
					externalView(_view, scope) {
						seen.push({
							isMe: scope.isMe,
							isOwnSubject: scope.isOwnSubject,
							hasOwner: scope.owner !== undefined,
						});
					},
				},
			],
		});

		moderateExternalView(m.externalEmbedView({ title: 'ext' }).external, ctx);
		expect(seen).toEqual([{ isMe: false, isOwnSubject: false, hasOwner: false }]);
	});

	it('dispatches content labels, subject hook, account hook, account labels, then profile labels in order', () => {
		const events: string[] = [];
		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [
				{
					labels(_labels, scope) {
						events.push(`labels:${scope.target}`);
					},
					post() {
						events.push('post');
					},
					account() {
						events.push('account');
					},
				},
			],
		});

		const bob = m.profileView({
			handle: 'bob.test',
			labels: [
				m.label({ val: '!warn', uri: `at://${BOB}/app.bsky.actor.profile/self` }),
				m.label({ val: '!warn', uri: BOB }),
			],
		});
		const post = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			labels: [m.label({ val: '!warn', uri: `at://${BOB}/app.bsky.feed.post/fake` })],
		});

		moderatePost(post, ctx);
		expect(events).toEqual(['labels:content', 'post', 'account', 'labels:account', 'labels:profile']);
	});

	it('skips the labels hook when a subject has undefined or empty labels', () => {
		let labelCalls = 0;
		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [
				{
					labels() {
						labelCalls++;
					},
				},
			],
		});

		moderateProfile(m.profileView({ handle: 'bob.test' }), ctx);
		moderateProfile(m.profileView({ handle: 'bob.test', labels: [] }), ctx);
		expect(labelCalls).toBe(0);
	});
});

describe('downgradeDecision', () => {
	it('preserves list filtering while stripping covers and badges without mutating input', () => {
		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [withRelationships()],
		});
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const original = moderatePost(m.postView({ record: m.post({ text: 'hi' }), author: bob }), ctx);
		const downgraded = downgradeDecision(original);

		expect(original[0]!.downgraded).toBe(false);
		expect(downgraded[0]!.downgraded).toBe(true);

		expect(shouldFilter(downgraded, 'content')).toBe(true);
		expect(shouldFilter(downgraded, 'profile')).toBe(true);
		expect(resolveContent(downgraded, 'list').cover).toBeNull();
		expect(resolveContent(downgraded, 'view').informs).toHaveLength(0);
		expect(resolveProfile(downgraded, 'view').alerts).toHaveLength(0);
	});

	it('is idempotent on already-downgraded causes and handles empty decisions', () => {
		expect(downgradeDecision([])).toEqual([]);

		const ctx = createModerationContext({
			viewerDid: ALICE,
			features: [withRelationships()],
		});
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const once = downgradeDecision(moderateProfile(bob, ctx));
		const twice = downgradeDecision(once);

		expect(twice).toEqual(once);
		expect(twice[0]).toBe(once[0]);
	});
});

describe('custom features', () => {
	it('supports module-augmented cause narrowing and reference dedupe in mergeCovers', () => {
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
