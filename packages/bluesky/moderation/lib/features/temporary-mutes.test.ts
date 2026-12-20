import type { Did } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import {
	ModerationPriority,
	createModerationContext,
	moderateFeedGenerator,
	moderatePost,
	moderateProfile,
	withRelationships,
	withTemporaryMutes,
} from '../index.ts';

const SELF: Did = 'did:web:self.test';

describe('withTemporaryMutes', () => {
	it('returns an inert feature when given an empty iterable', () => {
		const emptyArray = withTemporaryMutes([]);
		const emptySet = withTemporaryMutes(new Set());
		expect(Object.keys(emptyArray)).toEqual([]);
		expect(Object.keys(emptySet)).toEqual([]);

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [emptyArray],
		});
		expect(moderateProfile(m.profileView({ handle: 'bob.test' }), ctx)).toHaveLength(0);
	});

	it('emits temporary mute causes with standard mute surface effects for matching DIDs', () => {
		const bob = m.profileView({ handle: 'bob.test' });
		const carla = m.profileView({ handle: 'carla.test' });

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [withTemporaryMutes(new Set([bob.did]))],
		});

		const bobDecision = moderateProfile(bob, ctx);
		expect(bobDecision).toMatchObject([
			{
				type: 'muted',
				subject: bob.did,
				priority: ModerationPriority.Mute,
				source: { type: 'temporary' },
				noOverride: false,
				downgraded: false,
			},
		]);
		expect(summarizeDecision(bobDecision)).toEqual({
			content: { filter: true, cover: 'list', badge: { view: 'inform' } },
			profile: { filter: true, badge: { list: 'inform', view: 'alert' } },
		});

		expect(moderateProfile(carla, ctx)).toHaveLength(0);
	});

	it('applies across posts, quoted posts (downgraded), and creator-owned subjects', () => {
		const bob = m.profileView({ handle: 'bob.test' });
		const alice = m.profileView({ handle: 'alice.test' });

		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [withTemporaryMutes([bob.did])],
		});

		const bobPost = moderatePost(m.postView({ record: m.post({ text: 'hi' }), author: bob }), ctx);
		expect(bobPost).toMatchObject([{ type: 'muted', source: { type: 'temporary' }, downgraded: false }]);

		const quoteBob = moderatePost(
			m.postView({
				record: m.post({ text: 'quoting' }),
				author: alice,
				embed: m.embedRecordView({ record: m.post({ text: 'quoted' }), author: bob }),
			}),
			ctx,
		);
		expect(quoteBob).toMatchObject([{ type: 'muted', source: { type: 'temporary' }, downgraded: true }]);
		expect(summarizeDecision(quoteBob)).toEqual({
			content: { filter: true },
			profile: { filter: true },
		});

		const bobFeed = moderateFeedGenerator(m.feedGeneratorView({ creator: bob, displayName: 'Feed' }), ctx);
		expect(bobFeed).toMatchObject([{ type: 'muted', source: { type: 'temporary' } }]);
	});

	it('does not temporarily mute the viewer or quotes inside the viewer’s own posts', () => {
		const self = m.profileView({ handle: 'self.test' });
		const bob = m.profileView({ handle: 'bob.test' });

		const ctx = createModerationContext({
			viewerDid: self.did,
			features: [withTemporaryMutes([self.did, bob.did])],
		});

		expect(moderateProfile(self, ctx)).toHaveLength(0);
		expect(
			moderatePost(
				m.postView({
					record: m.post({ text: 'my quote' }),
					author: self,
					embed: m.embedRecordView({ record: m.post({ text: 'quoted' }), author: bob }),
				}),
				ctx,
			),
		).toHaveLength(0);
	});

	it('coexists alongside permanent mutes from withRelationships', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ muted: true }),
		});
		const ctx = createModerationContext({
			viewerDid: SELF,
			features: [withRelationships(), withTemporaryMutes([bob.did])],
		});

		const decision = moderateProfile(bob, ctx);
		expect(decision).toMatchObject([
			{ type: 'muted', source: { type: 'direct' } },
			{ type: 'muted', source: { type: 'temporary' } },
		]);
	});
});
