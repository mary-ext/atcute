import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import {
	createModerationContext,
	moderatePost,
	moderateProfile,
	withRelationships,
	withTemporaryMutes,
} from '../index.ts';

const makeBlockedQuotePost = (viewer: ReturnType<typeof m.actorViewerState>) =>
	m.postView({
		record: m.post({ text: 'hello' }),
		author: m.profileView({ handle: 'alice.test' }),
		embed: m.embedRecordBlockedView({ did: 'did:web:bob.test', viewer }),
	});

describe('relationships and temporary mutes', () => {
	it('records direct, list, and temporary mute sources with the account DID as subject', () => {
		const list = m.listViewBasic({ name: 'Mute List' });
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const carla = m.profileView({
			handle: 'carla.test',
			viewer: m.actorViewerState({ muted: true, mutedByList: list }),
		});
		const dan = m.profileView({ handle: 'dan.test' });

		const ctx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withRelationships(), withTemporaryMutes([dan.did])],
		});

		expect(moderateProfile(bob, ctx)[0]).toMatchObject({
			type: 'muted',
			subject: bob.did,
			source: { type: 'direct' },
		});

		expect(moderateProfile(carla, ctx)[0]).toMatchObject({
			type: 'muted',
			subject: carla.did,
			source: { type: 'list', list },
		});

		expect(moderateProfile(dan, ctx)[0]).toMatchObject({
			type: 'muted',
			subject: dan.did,
			source: { type: 'temporary' },
		});
	});

	it('does not temporarily mute the viewer themselves or unlisted accounts', () => {
		const alice = m.profileView({ handle: 'alice.test' });
		const bob = m.profileView({ handle: 'bob.test' });

		const selfCtx = createModerationContext({
			viewerDid: alice.did,
			features: [withTemporaryMutes([alice.did])],
		});
		expect(moderateProfile(alice, selfCtx)).toHaveLength(0);

		const otherCtx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withTemporaryMutes([bob.did])],
		});
		expect(moderateProfile(alice, otherCtx)).toHaveLength(0);
	});

	it('records direct and list blocking sources with blocked noOverride reason', () => {
		const list = m.listViewBasic({ name: 'Block List' });
		const direct = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ blocking: 'at://did:web:self.test/app.bsky.graph.block/1' }),
		});
		const viaList = m.profileView({
			handle: 'carla.test',
			viewer: m.actorViewerState({
				blocking: 'at://did:web:self.test/app.bsky.graph.block/2',
				blockingByList: list,
			}),
		});

		const ctx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withRelationships()],
		});

		expect(moderateProfile(direct, ctx)[0]).toMatchObject({
			type: 'blocking',
			subject: direct.did,
			source: null,
			noOverride: 'blocked',
		});

		expect(moderateProfile(viaList, ctx)[0]).toMatchObject({
			type: 'blocking',
			subject: viaList.did,
			source: list,
			noOverride: 'blocked',
		});
	});

	it('evaluates relationships on the author behind a blocked quote', () => {
		const ctx = createModerationContext({
			viewerDid: 'did:web:self.test',
			features: [withRelationships()],
		});

		const mutedRes = moderatePost(makeBlockedQuotePost(m.actorViewerState({ muted: true })), ctx);
		expect(mutedRes).toMatchObject([{ type: 'muted', subject: 'did:web:bob.test', downgraded: true }]);

		const blockingRes = moderatePost(
			makeBlockedQuotePost(
				m.actorViewerState({ blocking: 'at://did:web:self.test/app.bsky.graph.block/fake' }),
			),
			ctx,
		);
		expect(blockingRes).toMatchObject([{ type: 'blocking', subject: 'did:web:bob.test', downgraded: true }]);

		const blockedByRes = moderatePost(makeBlockedQuotePost(m.actorViewerState({ blockedBy: true })), ctx);
		expect(blockedByRes).toMatchObject([
			{ type: 'blocked-by', subject: 'did:web:bob.test', downgraded: true },
		]);
	});
});
