import type { ComAtprotoLabelDefs } from '@atcute/atproto';
import type { Did, Handle } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import { createSubjectContext } from '../_test-util/context.ts';
import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import { type ExternalViewSubject, createModerationContext, moderateExternalView } from '../index.ts';

const LABELER: Did = m.FAKE_LABELER_DID;
const OWNER: Did = 'did:web:bob.test';
const VIEWER: Did = 'did:web:alice.test';
const EXTERNAL_URI = 'https://example.com/article' as const;

const externalLabel = (val: string, src: Did = LABELER): ComAtprotoLabelDefs.Label => {
	return m.label({ val, uri: EXTERNAL_URI, src });
};

const docRef = (repo: string) => {
	return m.strongRef({ uri: `at://${repo}/site.standard.document/article` });
};

const base = {
	uri: EXTERNAL_URI,
	title: 'Example content',
	description: 'An example external view',
} as const;

const ALL_VIEWS: ExternalViewSubject[] = [
	{ $type: 'app.bsky.embed.external#viewExternal', ...base },
	{ $type: 'app.bsky.embed.external#viewArticle', ...base },
	{ $type: 'app.bsky.embed.external#viewArticlePublication', ...base },
	{ $type: 'app.bsky.embed.external#viewGallery', ...base, items: [] },
	{ $type: 'app.bsky.embed.external#viewLivestream', ...base, active: true },
];

describe.each(ALL_VIEWS)('moderateExternalView ($$type)', (view) => {
	it('produces no causes when the view has no labels or matching profiles', () => {
		expect(moderateExternalView(view, createSubjectContext(VIEWER))).toHaveLength(0);
	});

	it('evaluates media and content labels from subscribed labelers and ignores unsubscribed ones', () => {
		const ctx = createSubjectContext(VIEWER);

		expect(
			summarizeDecision(moderateExternalView({ ...view, labels: [externalLabel('porn')] }, ctx)),
		).toEqual({ content: { filter: true, media: true } });

		expect(
			summarizeDecision(moderateExternalView({ ...view, labels: [externalLabel('!warn')] }, ctx)),
		).toEqual({ content: { cover: 'always' } });

		expect(
			moderateExternalView({ ...view, labels: [externalLabel('porn', 'did:web:unknown.test')] }, ctx),
		).toHaveLength(0);
	});

	it('applies self-labels only from the primary backing record owner and respects viewer ownership', () => {
		const subject: ExternalViewSubject = {
			...view,
			labels: [externalLabel('porn', OWNER), externalLabel('porn', VIEWER)],
			associatedRefs: [docRef(OWNER), docRef(VIEWER)],
			associatedProfiles: [m.profileView({ handle: 'alice.test' })],
		};

		const asOther = moderateExternalView(subject, createSubjectContext(VIEWER));
		expect(asOther).toMatchObject([{ type: 'label', source: null, label: { src: OWNER } }]);
		expect(summarizeDecision(asOther)).toEqual({ content: { filter: true, media: true } });

		const asOwner = moderateExternalView(subject, createSubjectContext(OWNER));
		expect(asOwner).toMatchObject([{ type: 'label', source: null, label: { src: OWNER } }]);
		expect(summarizeDecision(asOwner)).toEqual({ content: { media: true } });
	});

	it('combines content labels with matching owner account labels, profile labels, and relationships, ignoring unrelated profiles', () => {
		const subject: ExternalViewSubject = {
			...view,
			labels: [externalLabel('!warn')],
			associatedRefs: [docRef(OWNER)],
			associatedProfiles: [
				m.profileView({
					handle: 'carla.test',
					viewer: m.actorViewerState({ muted: true }),
				}),
				m.profileView({
					handle: 'bob.test',
					viewer: m.actorViewerState({
						muted: true,
						blocking: `at://${VIEWER}/app.bsky.graph.block/1`,
						blockedBy: true,
					}),
					labels: [
						m.label({ val: '!hide', uri: OWNER }),
						m.label({ val: 'porn', uri: `at://${OWNER}/app.bsky.actor.profile/self` }),
					],
				}),
			],
		};

		const decision = moderateExternalView(subject, createSubjectContext(VIEWER));
		expect(decision).toMatchObject([
			{ type: 'label', target: 'content', subject: EXTERNAL_URI },
			{ type: 'muted', subject: OWNER },
			{ type: 'blocking', subject: OWNER },
			{ type: 'blocked-by', subject: OWNER },
			{ type: 'label', target: 'account', subject: OWNER },
			{ type: 'label', target: 'profile', subject: `at://${OWNER}/app.bsky.actor.profile/self` },
		]);
		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, cover: 'always:forced', badge: { view: 'inform' } },
			profile: {
				filter: true,
				cover: 'always:forced',
				media: 'forced',
				text: 'forced',
				badge: { list: 'inform', view: 'alert' },
			},
		});
	});

	it('does not infer ownership when associatedRefs is missing, empty, or handle-based', () => {
		const ctx = createSubjectContext(VIEWER);

		for (const associatedRefs of [undefined, []]) {
			const noRefs = moderateExternalView(
				{
					...view,
					labels: [externalLabel('porn', OWNER)],
					associatedRefs,
					associatedProfiles: [
						m.profileView({ handle: 'bob.test', viewer: m.actorViewerState({ muted: true }) }),
					],
				},
				ctx,
			);
			expect(noRefs).toHaveLength(0);
		}

		// handle-based backing ref does not match OWNER for self-labels or associatedProfiles,
		// while subscribed labeler labels still apply
		const handleRef = moderateExternalView(
			{
				...view,
				labels: [externalLabel('porn', OWNER), externalLabel('!warn', LABELER)],
				associatedRefs: [docRef('bob.test')],
				associatedProfiles: [
					m.profileView({ handle: 'bob.test', viewer: m.actorViewerState({ muted: true }) }),
				],
			},
			ctx,
		);
		expect(handleRef).toMatchObject([{ type: 'label', source: LABELER }]);
	});

	it('applies labels for signed out viewers', () => {
		const labeled = { ...view, labels: [externalLabel('porn'), externalLabel('!no-unauthenticated')] };

		expect(summarizeDecision(moderateExternalView(labeled, createSubjectContext(undefined)))).toEqual({
			content: { filter: true, cover: 'always:forced', media: true },
		});
		expect(summarizeDecision(moderateExternalView(labeled, createSubjectContext(VIEWER)))).toEqual({
			content: { filter: true, media: true },
		});
	});
});

const postBy = (handle: Handle) => {
	return m.postView({ record: m.post({ text: 'read this' }), author: m.profileView({ handle }) });
};

describe('moderateExternalView with an embedding post', () => {
	const view: ExternalViewSubject = {
		...base,
		labels: [externalLabel('porn')],
		associatedRefs: [docRef(OWNER)],
		associatedProfiles: [m.profileView({ handle: 'bob.test', viewer: m.actorViewerState({ muted: true }) })],
	};

	it('never filters cards on the viewer’s own post, while keeping label covers', () => {
		const decision = moderateExternalView(view, createSubjectContext(VIEWER), { post: postBy('alice.test') });
		expect(summarizeDecision(decision)).toEqual({ content: { media: true } });
	});

	it('evaluates the backing owner when someone else posts the card', () => {
		const post = postBy('carla.test');

		expect(moderateExternalView(view, createSubjectContext(VIEWER), { post })).toEqual(
			moderateExternalView(view, createSubjectContext(VIEWER)),
		);
		// the viewer's own article gets no exemption inside another account's post
		expect(summarizeDecision(moderateExternalView(view, createSubjectContext(OWNER), { post }))).toEqual({
			content: { filter: true, media: true },
		});
	});

	it('exposes the post and its ownership to feature hooks', () => {
		const seen: unknown[] = [];
		const post = postBy('alice.test');
		const ctx = createModerationContext({
			viewerDid: VIEWER,
			features: [
				{
					externalView(_view, { isMe, isOwnSubject, post }) {
						seen.push({ isMe, isOwnSubject, uri: post?.uri });
					},
				},
			],
		});

		moderateExternalView(view, ctx, { post });
		moderateExternalView(view, ctx);
		expect(seen).toEqual([
			{ isMe: false, isOwnSubject: true, uri: post.uri },
			{ isMe: false, isOwnSubject: false, uri: undefined },
		]);
	});
});
