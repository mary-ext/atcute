import type { Did } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import {
	ModerationPriority,
	createModerationContext,
	moderatePost,
	moderateProfile,
	resolveContent,
	withRelationships,
} from '../index.ts';

const SELF: Did = 'did:web:self.test';

const makeBlockedQuotePost = (viewer: ReturnType<typeof m.actorViewerState>) =>
	m.postView({
		record: m.post({ text: 'hello' }),
		author: m.profileView({ handle: 'alice.test' }),
		embed: m.embedRecordBlockedView({ did: 'did:web:bob.test', viewer }),
	});

describe('withRelationships', () => {
	const ctx = createModerationContext({
		viewerDid: SELF,
		features: [withRelationships()],
	});

	it('produces no causes when account has no viewer state or no active blocks/mutes', () => {
		expect(moderateProfile(m.profileView({ handle: 'bob.test' }), ctx)).toHaveLength(0);
		expect(
			moderateProfile(
				m.profileView({
					handle: 'bob.test',
					viewer: m.actorViewerState({ following: `at://${SELF}/app.bsky.graph.follow/1` }),
				}),
				ctx,
			),
		).toHaveLength(0);
	});

	it('records direct and list mute sources with Mute priority', () => {
		const list = m.listViewBasic({ name: 'Mute List' });
		const direct = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const viaList = m.profileView({
			handle: 'carla.test',
			viewer: m.actorViewerState({ muted: true, mutedByList: list }),
		});

		expect(moderateProfile(direct, ctx)).toMatchObject([
			{
				type: 'muted',
				subject: direct.did,
				priority: ModerationPriority.Mute,
				source: { type: 'direct' },
				noOverride: false,
			},
		]);

		expect(moderateProfile(viaList, ctx)).toMatchObject([
			{
				type: 'muted',
				subject: viaList.did,
				priority: ModerationPriority.Mute,
				source: { type: 'list', list },
				noOverride: false,
			},
		]);
	});

	it('records direct blocking, list blocking, and blocked-by with blocked noOverride reason', () => {
		const list = m.listViewBasic({ name: 'Block List' });
		const direct = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ blocking: `at://${SELF}/app.bsky.graph.block/1` }),
		});
		const viaList = m.profileView({
			handle: 'carla.test',
			viewer: m.actorViewerState({
				blocking: `at://${SELF}/app.bsky.graph.block/2`,
				blockingByList: list,
			}),
		});
		const blockedBy = m.profileView({
			handle: 'dan.test',
			viewer: m.actorViewerState({ blockedBy: true }),
		});

		expect(moderateProfile(direct, ctx)).toMatchObject([
			{
				type: 'blocking',
				subject: direct.did,
				priority: ModerationPriority.Blocking,
				source: null,
				noOverride: 'blocked',
			},
		]);

		expect(moderateProfile(viaList, ctx)).toMatchObject([
			{
				type: 'blocking',
				subject: viaList.did,
				priority: ModerationPriority.Blocking,
				source: list,
				noOverride: 'blocked',
			},
		]);

		expect(moderateProfile(blockedBy, ctx)).toMatchObject([
			{
				type: 'blocked-by',
				subject: blockedBy.did,
				priority: ModerationPriority.BlockedBy,
				noOverride: 'blocked',
			},
		]);
	});

	it('emits all active relationships and sorts blocking > blocked-by > muted in UI covers', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({
				muted: true,
				blocking: `at://${SELF}/app.bsky.graph.block/1`,
				blockedBy: true,
			}),
		});

		const decision = moderateProfile(bob, ctx);
		expect(decision).toHaveLength(3);

		const list = resolveContent(decision, 'list');
		expect(list.cover!.causes.map((c) => c.type)).toEqual(['blocking', 'blocked-by', 'muted']);
		expect(list.cover!.noOverride).toBe('blocked');
	});

	it('suppresses relationships on viewer’s own profile, own post, and quotes inside own post', () => {
		const selfWithViewer = m.profileView({
			handle: 'self.test',
			viewer: m.actorViewerState({
				muted: true,
				blocking: `at://${SELF}/app.bsky.graph.block/1`,
				blockedBy: true,
			}),
		});
		expect(moderateProfile(selfWithViewer, ctx)).toHaveLength(0);

		const ownPostQuotingBlocked = m.postView({
			record: m.post({ text: 'quoting' }),
			author: m.profileView({ handle: 'self.test' }),
			embed: m.embedRecordBlockedView({
				did: 'did:web:bob.test',
				viewer: m.actorViewerState({
					muted: true,
					blocking: `at://${SELF}/app.bsky.graph.block/1`,
					blockedBy: true,
				}),
			}),
		});
		expect(moderatePost(ownPostQuotingBlocked, ctx)).toHaveLength(0);

		// another user quoting the viewer never emits relationships on the viewer
		const otherPostQuotingSelf = m.postView({
			record: m.post({ text: 'quoting self' }),
			author: m.profileView({ handle: 'alice.test' }),
			embed: m.embedRecordView({
				record: m.post({ text: 'my post' }),
				author: selfWithViewer,
			}),
		});
		expect(moderatePost(otherPostQuotingSelf, ctx)).toHaveLength(0);
	});

	it('evaluates relationships on the author behind a blocked quote as downgraded causes', () => {
		const mutedRes = moderatePost(makeBlockedQuotePost(m.actorViewerState({ muted: true })), ctx);
		expect(mutedRes).toMatchObject([{ type: 'muted', subject: 'did:web:bob.test', downgraded: true }]);

		const blockingRes = moderatePost(
			makeBlockedQuotePost(m.actorViewerState({ blocking: `at://${SELF}/app.bsky.graph.block/fake` })),
			ctx,
		);
		expect(blockingRes).toMatchObject([{ type: 'blocking', subject: 'did:web:bob.test', downgraded: true }]);

		const blockedByRes = moderatePost(makeBlockedQuotePost(m.actorViewerState({ blockedBy: true })), ctx);
		expect(blockedByRes).toMatchObject([
			{ type: 'blocked-by', subject: 'did:web:bob.test', downgraded: true },
		]);
	});
});
