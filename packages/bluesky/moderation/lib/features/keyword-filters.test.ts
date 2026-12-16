import type { ResourceUri } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import {
	createKeywordPattern,
	createModerationContext,
	interpretKeywordFilters,
	interpretMutedWordPreference,
	matchKeywordFilters,
	moderateExternalView,
	moderatePost,
	withKeywordFilters,
} from '../index.ts';

const FAKE_FOLLOW = 'at://did:web:alice.test/app.bsky.graph.follow/fake' as ResourceUri;

const ctxWithWord = (
	value: string,
	options: {
		targets?: ('content' | 'tag')[];
		actorTarget?: 'all' | 'exclude-following';
	} = {},
) => {
	return createModerationContext({
		viewerDid: 'did:web:alice.test',
		features: [
			withKeywordFilters([
				interpretMutedWordPreference({
					id: 'kw-1',
					value,
					targets: options.targets ?? ['content'],
					actorTarget: options.actorTarget ?? 'all',
				}),
			]),
		],
	});
};

describe('createKeywordPattern', () => {
	it('never matches for empty or whitespace-only inputs', () => {
		expect(createKeywordPattern({ value: '   ', whole: true }).test('literally anything')).toBe(false);
		expect(createKeywordPattern([]).test('literally anything')).toBe(false);
	});

	it('normalizes every whitespace gap in a multi-word phrase', () => {
		const pattern = createKeywordPattern({ value: 'foo bar baz', whole: true });

		expect(pattern.test('a foo bar baz here')).toBe(true);
		expect(pattern.test('a foo bar  baz here')).toBe(true);
		expect(pattern.test('a foo bar\tbaz here')).toBe(true);
	});

	it('escapes regex metacharacters and honors whole-word boundaries', () => {
		const whole = createKeywordPattern({ value: 'cat', whole: true });
		expect(whole.test('a cat sat')).toBe(true);
		expect(whole.test('concatenate')).toBe(false);

		const partial = createKeywordPattern({ value: 'c++', whole: false });
		expect(partial.test('writing C++ today')).toBe(true);
	});
});

describe('interpretKeywordFilters and matchKeywordFilters', () => {
	it('preserves pref.value as filter name', () => {
		const filters = interpretKeywordFilters([
			{
				$type: 'app.bsky.actor.defs#mutedWordsPref',
				items: [{ id: 'w1', value: 'spoilers', targets: ['content'] }],
			},
		]);

		expect(filters).toHaveLength(1);
		expect(filters[0]?.id).toBe('w1');
		expect(filters[0]?.name).toBe('spoilers');
	});

	it('honors expiry timestamps', () => {
		const expired = interpretMutedWordPreference({
			value: 'spoiler',
			targets: ['content'],
			expiresAt: '2000-01-01T00:00:00.000Z',
		});
		const future = interpretMutedWordPreference({
			value: 'spoiler',
			targets: ['content'],
			expiresAt: '2999-01-01T00:00:00.000Z',
		});
		const permanent = interpretMutedWordPreference({ value: 'spoiler', targets: ['content'] });

		expect(expired.expiresAt).toBeTypeOf('number');
		expect(matchKeywordFilters([expired], { text: 'a spoiler appears' })).toBeNull();
		expect(matchKeywordFilters([future], { text: 'a spoiler appears' })).toBe(future);
		expect(permanent.expiresAt).toBeUndefined();
		expect(matchKeywordFilters([permanent], { text: 'a spoiler appears' })).toBe(permanent);
	});

	it('matches tags for content and tag targets, and skips body text for tag-only filters', () => {
		const contentFilter = interpretMutedWordPreference({ value: 'spoiler', targets: ['content'] });
		const tagFilter = interpretMutedWordPreference({ value: 'spoiler', targets: ['tag'] });

		expect(matchKeywordFilters([contentFilter], { text: 'nothing', tags: ['spoiler'] })).toBe(contentFilter);
		expect(matchKeywordFilters([tagFilter], { text: 'nothing', tags: ['spoiler'] })).toBe(tagFilter);
		expect(matchKeywordFilters([tagFilter], { text: 'a spoiler appears', tags: [] })).toBeNull();
	});
});

describe('withKeywordFilters on posts', () => {
	it('filters and covers matching post text, preserving filter name and post URI as subject', () => {
		const post = m.postView({
			record: m.post({ text: 'big spoiler ahead' }),
			author: m.profileView({ handle: 'bob.test' }),
		});

		const decision = moderatePost(post, ctxWithWord('spoiler'));
		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, cover: 'always' },
		});

		expect(decision[0]).toMatchObject({
			type: 'muted-keyword',
			subject: post.uri,
			source: { name: 'spoiler' },
		});
	});

	it('does not mute the viewer’s own posts', () => {
		const post = m.postView({
			record: m.post({ text: 'my own spoiler' }),
			author: m.profileView({ handle: 'alice.test' }),
		});

		expect(moderatePost(post, ctxWithWord('spoiler'))).toHaveLength(0);
	});

	it('matches outline tags and facet hashtags', () => {
		const tagged = m.postView({
			record: m.post({ text: 'hi', tags: ['spoiler'] }),
			author: m.profileView({ handle: 'bob.test' }),
		});
		const faceted = m.postView({
			record: m.post({
				text: 'hi #spoiler',
				facets: [
					{
						index: { byteStart: 3, byteEnd: 11 },
						features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'spoiler' }],
					},
				],
			}),
			author: m.profileView({ handle: 'bob.test' }),
		});

		const ctx = ctxWithWord('spoiler', { targets: ['tag'] });
		expect(moderatePost(tagged, ctx)).toHaveLength(1);
		expect(moderatePost(faceted, ctx)).toHaveLength(1);
	});

	it('matches alt text on images, gallery, and video embeds', () => {
		const ctx = ctxWithWord('spoiler');
		const bob = m.profileView({ handle: 'bob.test' });

		const imgPost = m.postView({
			record: m.post({ text: 'look' }),
			author: bob,
			embed: m.imagesEmbedView({ alts: ['cat', 'spoiler alert'] }),
		});
		const galleryPost = m.postView({
			record: m.post({ text: 'look' }),
			author: bob,
			embed: m.galleryEmbedView({ alts: ['cat', 'spoiler alert'] }),
		});
		const cleanGalleryPost = m.postView({
			record: m.post({ text: 'look' }),
			author: bob,
			embed: m.galleryEmbedView({ alts: ['cat', ''] }),
		});
		const videoPost = m.postView({
			record: m.post({ text: 'look' }),
			author: bob,
			embed: m.videoEmbedView({ alt: 'spoiler clip' }),
		});

		expect(moderatePost(imgPost, ctx)).toHaveLength(1);
		expect(moderatePost(galleryPost, ctx)).toHaveLength(1);
		expect(moderatePost(cleanGalleryPost, ctx)).toHaveLength(0);
		expect(moderatePost(videoPost, ctx)).toHaveLength(1);
	});

	it('matches gallery alt text in a quoted post', () => {
		const post = m.postView({
			record: m.post({ text: 'check this out' }),
			author: m.profileView({ handle: 'bob.test' }),
			embed: m.embedRecordView({
				record: m.post({ text: 'nothing here' }),
				author: m.profileView({ handle: 'carla.test' }),
				embeds: [m.galleryEmbedView({ alts: ['spoiler alert'] })],
			}),
		});

		expect(summarizeDecision(moderatePost(post, ctxWithWord('spoiler')))).toEqual({
			content: { filter: true, cover: 'always' },
		});
	});

	it('evaluates exclude-following against the quoted author for quoted embeds', () => {
		const ctx = ctxWithWord('spoiler', { actorTarget: 'exclude-following' });
		const followed = m.actorViewerState({ following: FAKE_FOLLOW });

		const makeQuote = (quotedFollowed: boolean) =>
			m.postView({
				record: m.post({ text: 'check this out' }),
				author: m.profileView({
					handle: 'bob.test',
					viewer: quotedFollowed ? undefined : followed,
				}),
				embed: m.embedRecordView({
					record: m.post({ text: 'nothing here' }),
					author: m.profileView({
						handle: 'carla.test',
						viewer: quotedFollowed ? followed : undefined,
					}),
					embeds: [m.externalEmbedView({ title: 'spoiler alert' })],
				}),
			});

		expect(moderatePost(makeQuote(false), ctx)).toHaveLength(1);
		expect(moderatePost(makeQuote(true), ctx)).toHaveLength(0);
	});

	it('matches embedded feed generator, list, and starter pack metadata', () => {
		const ctx = ctxWithWord('spoiler');
		const bob = m.profileView({ handle: 'bob.test' });
		const carla = m.profileView({ handle: 'carla.test' });

		const withFeed = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			embed: {
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.feed.defs#generatorView',
					...m.feedGeneratorView({ creator: carla, displayName: 'Spoiler Feed' }),
				},
			},
		});
		const withList = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			embed: {
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.graph.defs#listView',
					...m.listView({ creator: carla, name: 'Spoiler List' }),
				},
			},
		});
		const withPack = m.postView({
			record: m.post({ text: 'hi' }),
			author: bob,
			embed: {
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.graph.defs#starterPackViewBasic',
					...m.starterPackViewBasic({ creator: carla, name: 'Spoiler Pack' }),
				},
			},
		});

		expect(moderatePost(withFeed, ctx)).toHaveLength(1);
		expect(moderatePost(withList, ctx)).toHaveLength(1);
		expect(moderatePost(withPack, ctx)).toHaveLength(1);
	});

	it('ignores non-post embedded records and does not match coerced "undefined"', () => {
		const post = m.postView({
			record: m.post({ text: 'check this out' }),
			author: m.profileView({ handle: 'bob.test' }),
			embed: {
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.embed.record#viewRecord',
					uri: 'at://did:web:carla.test/app.bsky.feed.post/fake',
					cid: m.FAKE_CID,
					author: m.profileView({ handle: 'carla.test' }),
					value: { $type: 'com.example.other', foo: 123 },
					indexedAt: m.FAKE_TIMESTAMP,
				},
			},
		});

		expect(moderatePost(post, ctxWithWord('undefined'))).toHaveLength(0);
	});

	it('checks raw embed on quoted posts when hydrated embeds are absent, without recursing into nested quotes', () => {
		const rawEmbedQuote = m.postView({
			record: m.post({ text: 'look' }),
			author: m.profileView({ handle: 'bob.test' }),
			embed: m.embedRecordView({
				record: m.post({
					text: 'clean text',
					embed: {
						$type: 'app.bsky.embed.external',
						external: {
							uri: 'https://example.com',
							title: 'spoiler headline',
							description: '',
						},
					},
				}),
				author: m.profileView({ handle: 'carla.test' }),
			}),
		});

		expect(moderatePost(rawEmbedQuote, ctxWithWord('spoiler'))).toHaveLength(1);

		const nestedQuote = m.postView({
			record: m.post({ text: 'outer' }),
			author: m.profileView({ handle: 'bob.test' }),
			embed: m.embedRecordView({
				record: m.post({ text: 'middle' }),
				author: m.profileView({ handle: 'carla.test' }),
				embeds: [
					m.embedRecordView({
						record: m.post({ text: 'inner spoiler' }),
						author: m.profileView({ handle: 'dan.test' }),
					}),
				],
			}),
		});

		expect(moderatePost(nestedQuote, ctxWithWord('spoiler'))).toHaveLength(0);
	});

	it('falls back to raw record embed when hydrated embed is absent on a quoted ViewRecord', () => {
		const quoted = m.embedRecordView({
			record: m.post({
				text: 'clean text',
				embed: {
					$type: 'app.bsky.embed.external',
					external: {
						uri: 'https://example.com',
						title: 'spoiler headline',
						description: '',
					},
				},
			}),
			author: m.profileView({ handle: 'bob.test' }),
		}).record;

		if (quoted.$type !== 'app.bsky.embed.record#viewRecord') {
			throw new Error('expected viewRecord');
		}

		expect(moderatePost(quoted, ctxWithWord('spoiler'))).toHaveLength(1);
	});
});

describe('withKeywordFilters on external views', () => {
	it('matches title, description, and gallery alt text with the view URI as subject', () => {
		const ctx = ctxWithWord('spoiler');

		const external = m.externalEmbedView({
			uri: 'https://example.com/article',
			title: 'Big spoiler review',
			description: 'clean',
		}).external;
		const extDecision = moderateExternalView(external, ctx);
		expect(extDecision).toMatchObject([
			{ type: 'muted-keyword', subject: 'https://example.com/article', source: { name: 'spoiler' } },
		]);

		const galleryDecision = moderateExternalView(
			{
				$type: 'app.bsky.embed.external#viewGallery',
				uri: 'https://example.com/gallery',
				title: 'Photos',
				description: 'Trip',
				items: [
					{
						$type: 'app.bsky.embed.external#viewGalleryImage',
						alt: 'spoiler scene',
						fullsize: 'https://example.com/1.jpg',
						thumbnail: 'https://example.com/1-thumb.jpg',
					},
				],
			},
			ctx,
		);
		expect(galleryDecision).toMatchObject([
			{ type: 'muted-keyword', subject: 'https://example.com/gallery' },
		]);
	});

	it('honors exclude-following, viewer ownership, and tag-only filters on external views', () => {
		const bob = m.profileView({
			handle: 'bob.test',
			viewer: m.actorViewerState({ following: FAKE_FOLLOW }),
		});
		const alice = m.profileView({ handle: 'alice.test' });

		const fromFollowed = m.externalEmbedView({
			title: 'spoiler review',
			associatedRefs: [m.strongRef({ uri: `at://${bob.did}/site.standard.document/1` })],
			associatedProfiles: [bob],
		}).external;
		expect(
			moderateExternalView(fromFollowed, ctxWithWord('spoiler', { actorTarget: 'exclude-following' })),
		).toHaveLength(0);
		expect(moderateExternalView(fromFollowed, ctxWithWord('spoiler'))).toHaveLength(1);

		const ownView = m.externalEmbedView({
			title: 'spoiler review',
			associatedRefs: [m.strongRef({ uri: `at://${alice.did}/site.standard.document/1` })],
			associatedProfiles: [alice],
		}).external;
		expect(moderateExternalView(ownView, ctxWithWord('spoiler'))).toHaveLength(0);

		expect(moderateExternalView(fromFollowed, ctxWithWord('spoiler', { targets: ['tag'] }))).toHaveLength(0);
	});
});
