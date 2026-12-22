import type { AppBskyActorDefs, AppBskyEmbedRecord, AppBskyRichtextFacet } from '@atcute/bluesky';
import type { $type, ResourceUri } from '@atcute/lexicons';

import { assert, describe, expect, it } from 'vitest';

import * as m from '../_test-util/mock.ts';
import { summarizeDecision } from '../_test-util/summarize.ts';
import {
	type ExternalViewSubject,
	KeywordFilterFlags,
	ModerationPriority,
	createKeywordPattern,
	createModerationContext,
	interpretKeywordFilters,
	interpretMutedWordPreference,
	interpretMutedWordPreferences,
	matchKeywordFilters,
	moderateExternalView,
	moderateNotification,
	moderatePost,
	withKeywordFilters,
} from '../index.ts';

const FAKE_FOLLOW = 'at://did:web:alice.test/app.bsky.graph.follow/fake' as ResourceUri;

const bob = m.profileView({ handle: 'bob.test' });
const carla = m.profileView({ handle: 'carla.test' });
const followed = m.actorViewerState({ following: FAKE_FOLLOW });
const followedBob = m.profileView({ handle: 'bob.test', viewer: followed });

const postBy = (
	author: ReturnType<typeof m.profileView>,
	{
		embed,
		...record
	}: Omit<Partial<Parameters<typeof m.post>[0]>, 'embed'> & {
		embed?: Parameters<typeof m.postView>[0]['embed'];
	},
) => m.postView({ record: m.post({ text: 'look', ...record }), author, embed });

/** bob posting an embed that hasn't been hydrated by the AppView */
const postWithRawEmbed = (embed: Parameters<typeof m.post>[0]['embed']) => {
	return m.postView({ record: m.post({ text: 'look', embed }), author: bob });
};

const ctxWithWord = (
	value: string,
	options: {
		targets?: ('content' | 'tag')[];
		actorTarget?: 'all' | 'exclude-following';
		expiresAt?: string;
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
					expiresAt: options.expiresAt,
				}),
			]),
		],
	});
};

// #region pattern compilation

describe('createKeywordPattern', () => {
	it('never matches for empty or whitespace-only inputs', () => {
		expect(createKeywordPattern({ value: '   ', whole: true }).test('literally anything')).toBe(false);
		expect(createKeywordPattern({ value: '', whole: false }).test('')).toBe(false);
		expect(createKeywordPattern([]).test('literally anything')).toBe(false);
	});

	it('combines multiple matchers and skips empty entries cleanly', () => {
		const pattern = createKeywordPattern([
			{ value: '   ', whole: true },
			{ value: 'alpha', whole: true },
			{ value: '', whole: false },
			{ value: 'beta', whole: false },
		]);

		expect(pattern.test('an alpha test')).toBe(true);
		expect(pattern.test('alphabet')).toBe(false);
		expect(pattern.test('unbetable')).toBe(true);
		expect(pattern.test('gamma')).toBe(false);
	});

	it('normalizes every whitespace gap in a multi-word phrase and trims outer whitespace', () => {
		const pattern = createKeywordPattern({ value: '  foo   bar\tbaz  ', whole: true });

		expect(pattern.test('a foo bar baz here')).toBe(true);
		expect(pattern.test('a foo bar  baz here')).toBe(true);
		expect(pattern.test('a foo\nbar\tbaz here')).toBe(true);
		expect(pattern.test('a foobarbaz here')).toBe(false);
	});

	it('escapes regex metacharacters and honors whole-word boundaries on ASCII word edges only', () => {
		const whole = createKeywordPattern({ value: 'cat', whole: true });
		expect(whole.test('a CAT sat')).toBe(true);
		expect(whole.test('concatenate')).toBe(false);

		const partial = createKeywordPattern({ value: 'c++', whole: false });
		expect(partial.test('writing C++ today')).toBe(true);

		const punctEdges = createKeywordPattern({ value: '!command', whole: true });
		expect(punctEdges.test('bot !command here')).toBe(true);
		expect(punctEdges.test('bot !commanding here')).toBe(false);

		const smiley = createKeywordPattern({ value: ':)', whole: true });
		expect(smiley.test('so happy :)')).toBe(true);

		// non-ASCII scripts (CJK) and emoji do not add ASCII \b boundaries
		const cjk = createKeywordPattern({ value: 'インターネット', whole: true });
		expect(cjk.test('心配するのをやめてインターネットを愛する')).toBe(true);

		const singleKanji = createKeywordPattern({ value: '希', whole: true });
		expect(singleKanji.test('改善希望です')).toBe(true);

		const emoji = createKeywordPattern({ value: '🦋', whole: true });
		expect(emoji.test('post with🦋here')).toBe(true);
	});
});

// #endregion

// #region preference interpretation & standalone matching

describe('interpretKeywordFilters and matchKeywordFilters', () => {
	it('interprets targets, actorTarget, id, name, and expiresAt', () => {
		const pref: $type.enforce<AppBskyActorDefs.MutedWordsPref> = {
			$type: 'app.bsky.actor.defs#mutedWordsPref',
			items: [
				{ id: 'w1', value: 'spoilers', targets: ['content'], actorTarget: 'all' },
				{
					id: 'w2',
					value: 'news',
					targets: ['content', 'tag'],
					actorTarget: 'exclude-following',
					expiresAt: '2999-01-01T00:00:00.000Z',
				},
				{ value: 'bad-exp', targets: ['tag'], expiresAt: 'not-a-date' },
			],
		};

		const fromList = interpretMutedWordPreferences(pref);
		const fromPrefs = interpretKeywordFilters([
			{ $type: 'app.bsky.actor.defs#adultContentPref', enabled: false },
			pref,
		]);

		expect(fromList).toHaveLength(3);
		expect(fromPrefs).toHaveLength(3);
		expect(fromList[0]).toMatchObject({
			id: 'w1',
			name: 'spoilers',
			flags: KeywordFilterFlags.ApplyContent,
			expiresAt: undefined,
		});
		expect(fromList[1]).toMatchObject({
			id: 'w2',
			name: 'news',
			flags: KeywordFilterFlags.ApplyContent | KeywordFilterFlags.ApplyTopic | KeywordFilterFlags.NoFollowing,
			expiresAt: Date.parse('2999-01-01T00:00:00.000Z'),
		});
		expect(fromList[2]).toMatchObject({
			name: 'bad-exp',
			flags: KeywordFilterFlags.ApplyTopic,
			expiresAt: undefined,
		});

		expect(interpretKeywordFilters([])).toEqual([]);
	});

	it('honors expiry timestamps, NoFollowing on actor, zero-flag filters, and returns the first match', () => {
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
		const noFollow = interpretMutedWordPreference({
			value: 'spoiler',
			targets: ['content'],
			actorTarget: 'exclude-following',
		});
		const inert = interpretMutedWordPreference({ value: 'spoiler', targets: [] });

		expect(matchKeywordFilters([expired], { text: 'a spoiler appears' })).toBeNull();
		expect(matchKeywordFilters([future], { text: 'a spoiler appears' })).toBe(future);
		expect(matchKeywordFilters([inert], { text: 'a spoiler appears', tags: ['spoiler'] })).toBeNull();

		expect(matchKeywordFilters([noFollow], { text: 'a spoiler appears', actor: followedBob })).toBeNull();
		expect(matchKeywordFilters([noFollow], { text: 'a spoiler appears', actor: carla })).toBe(noFollow);

		// returns first matching filter in order
		expect(matchKeywordFilters([expired, future, noFollow], { text: 'a spoiler appears' })).toBe(future);
	});

	it('matches tags for content and tag targets, and skips body text for tag-only filters', () => {
		const contentFilter = interpretMutedWordPreference({ value: 'spoiler', targets: ['content'] });
		const tagFilter = interpretMutedWordPreference({ value: 'spoiler', targets: ['tag'] });

		expect(matchKeywordFilters([contentFilter], { text: 'nothing', tags: ['spoiler'] })).toBe(contentFilter);
		expect(matchKeywordFilters([tagFilter], { text: 'nothing', tags: ['spoiler'] })).toBe(tagFilter);
		expect(matchKeywordFilters([tagFilter], { text: 'a spoiler appears', tags: [] })).toBeNull();
	});
});

// #endregion

// #region posts

describe('withKeywordFilters on posts', () => {
	it('returns an inert feature when given an empty filter list', () => {
		const feature = withKeywordFilters([]);
		expect(Object.keys(feature)).toEqual([]);
	});

	it('filters and covers matching post text with Mute priority, filter name, and post URI as subject', () => {
		const post = m.postView({
			record: m.post({ text: 'big spoiler ahead' }),
			author: bob,
		});

		const decision = moderatePost(post, ctxWithWord('spoiler'));
		expect(summarizeDecision(decision)).toEqual({
			content: { filter: true, cover: 'always' },
		});
		expect(decision[0]).toMatchObject({
			type: 'muted-keyword',
			subject: post.uri,
			priority: ModerationPriority.Mute,
			source: { id: 'kw-1', name: 'spoiler' },
			noOverride: false,
			downgraded: false,
		});
	});

	it('does not mute the viewer’s own posts regardless of text, tags, or quoted content', () => {
		const self = m.profileView({ handle: 'alice.test' });
		const post = m.postView({
			record: m.post({ text: 'my own spoiler', tags: ['spoiler'] }),
			author: self,
			embed: m.embedRecordView({
				record: m.post({ text: 'quoted spoiler' }),
				author: bob,
			}),
		});

		expect(moderatePost(post, ctxWithWord('spoiler'))).toHaveLength(0);
	});

	it('honors expiry and mixed exclude-following / all filters on post authors', () => {
		const post = m.postView({ record: m.post({ text: 'alpha beta' }), author: followedBob });

		expect(moderatePost(post, ctxWithWord('alpha', { expiresAt: '2000-01-01T00:00:00.000Z' }))).toHaveLength(
			0,
		);
		expect(moderatePost(post, ctxWithWord('alpha', { actorTarget: 'exclude-following' }))).toHaveLength(0);

		// when one filter excludes following and another applies to all, the second still matches
		const mixedCtx = createModerationContext({
			viewerDid: 'did:web:alice.test',
			features: [
				withKeywordFilters([
					interpretMutedWordPreference({
						id: 'f-follow',
						value: 'alpha',
						targets: ['content'],
						actorTarget: 'exclude-following',
					}),
					interpretMutedWordPreference({
						id: 'f-all',
						value: 'beta',
						targets: ['content'],
						actorTarget: 'all',
					}),
				]),
			],
		});
		expect(moderatePost(post, mixedCtx)).toMatchObject([{ type: 'muted-keyword', source: { id: 'f-all' } }]);
	});

	it('matches outline tags and facet hashtags, including facets with multiple and non-tag features', () => {
		const ctx = ctxWithWord('spoiler', { targets: ['tag'] });
		const facet: AppBskyRichtextFacet.Main = {
			index: { byteStart: 3, byteEnd: 11 },
			features: [
				{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' },
				{ $type: 'app.bsky.richtext.facet#tag', tag: 'other' },
				{ $type: 'app.bsky.richtext.facet#tag', tag: 'spoiler' },
			],
		};

		expect(moderatePost(postBy(bob, { tags: ['spoiler'] }), ctx)).toHaveLength(1);
		expect(moderatePost(postBy(bob, { text: 'hi #spoiler', facets: [facet] }), ctx)).toHaveLength(1);
	});

	it.each([
		['images', postBy(bob, { embed: m.imagesEmbedView({ alts: ['cat', 'spoiler alert'] }) })],
		['a gallery', postBy(bob, { embed: m.galleryEmbedView({ alts: ['cat', 'spoiler alert'] }) })],
		['a video', postBy(bob, { embed: m.videoEmbedView({ alt: 'spoiler clip' }) })],
		['a link', postBy(bob, { embed: m.externalEmbedView({ title: 'clean', description: 'a spoiler' }) })],
		[
			'media next to a record',
			postBy(bob, {
				embed: m.embedRecordWithMediaView({
					record: m.embedRecordView({ record: m.post({ text: 'clean' }), author: bob }),
					media: m.galleryEmbedView({ alts: ['a spoiler'] }),
				}),
			}),
		],
		['raw images', postWithRawEmbed(m.rawImagesEmbed({ alts: ['a spoiler'] }))],
		['a raw gallery', postWithRawEmbed(m.rawGalleryEmbed({ alts: ['a spoiler'] }))],
		['a raw video', postWithRawEmbed(m.rawVideoEmbed({ alt: 'a spoiler' }))],
		['a raw link', postWithRawEmbed(m.rawExternalEmbed({ title: 'clean', description: 'a spoiler' }))],
		[
			'raw media next to a record',
			postWithRawEmbed(
				m.rawRecordWithMediaEmbed({
					uri: 'at://did:web:carla.test/app.bsky.feed.post/1',
					media: m.rawGalleryEmbed({ alts: ['a spoiler'] }),
				}),
			),
		],
	])('matches the content of %s', (_name, post) => {
		expect(moderatePost(post, ctxWithWord('spoiler'))).toHaveLength(1);
		expect(moderatePost(post, ctxWithWord('spoiler', { targets: ['tag'] }))).toHaveLength(0);
		expect(moderatePost(post, ctxWithWord('undefined'))).toHaveLength(0);
	});

	it('does not match "undefined" in a video without alt text', () => {
		const post = postBy(bob, { embed: m.videoEmbedView({}) });

		expect(moderatePost(post, ctxWithWord('undefined'))).toHaveLength(0);
	});

	it('falls back to hydrated media when post.record is not an app.bsky.feed.post', () => {
		const post = {
			...m.postView({
				record: m.post({ text: 'unused' }),
				author: bob,
				embed: m.imagesEmbedView({ alts: ['spoiler alt'] }),
			}),
			record: { $type: 'com.example.other' },
		};

		expect(moderatePost(post, ctxWithWord('spoiler'))).toHaveLength(1);
	});

	it.each([
		[
			'text next to media',
			m.embedRecordWithMediaView({
				record: m.embedRecordView({ record: m.post({ text: 'quoted spoiler' }), author: carla }),
				media: m.imagesEmbedView({ alts: ['clean'] }),
			}),
		],
		['tags', m.embedRecordView({ record: m.post({ text: 'clean', tags: ['spoiler'] }), author: carla })],
		[
			'hydrated embeds',
			m.embedRecordView({
				record: m.post({ text: 'clean' }),
				author: carla,
				embeds: [m.galleryEmbedView({ alts: ['spoiler alert'] })],
			}),
		],
		[
			'raw embeds',
			m.embedRecordView({
				record: m.post({
					text: 'clean',
					embed: m.rawRecordWithMediaEmbed({
						uri: 'at://did:web:dan.test/app.bsky.feed.post/inner',
						media: m.rawGalleryEmbed({ alts: ['a spoiler'] }),
					}),
				}),
				author: carla,
			}),
		],
	])('matches the %s of a quoted post', (_name, embed) => {
		expect(summarizeDecision(moderatePost(postBy(bob, { embed }), ctxWithWord('spoiler')))).toEqual({
			content: { filter: true, cover: 'always' },
		});
	});

	it('matches raw embeds of a quoted post that is moderated directly', () => {
		const { record: quoted } = m.embedRecordView({
			record: m.post({ text: 'clean text', embed: m.rawExternalEmbed({ title: 'spoiler headline' }) }),
			author: bob,
		});
		assert(quoted.$type === 'app.bsky.embed.record#viewRecord');

		expect(moderatePost(quoted, ctxWithWord('spoiler'))).toHaveLength(1);
	});

	it('does not match quotes inside of a quoted post', () => {
		const inner = m.embedRecordView({ record: m.post({ text: 'inner spoiler' }), author: carla });
		const post = postBy(bob, {
			embed: m.embedRecordView({ record: m.post({ text: 'middle' }), author: carla, embeds: [inner] }),
		});

		expect(moderatePost(post, ctxWithWord('spoiler'))).toHaveLength(0);
	});

	it('evaluates exclude-following against the quoted author for quoted embeds', () => {
		const ctx = ctxWithWord('spoiler', { actorTarget: 'exclude-following' });
		const quote = (author: typeof bob, quotedAuthor: typeof bob) => {
			const embeds = [m.externalEmbedView({ title: 'spoiler alert' })];

			return postBy(author, {
				embed: m.embedRecordView({ record: m.post({ text: 'clean' }), author: quotedAuthor, embeds }),
			});
		};
		const followedCarla = m.profileView({ handle: 'carla.test', viewer: followed });

		expect(moderatePost(quote(followedBob, carla), ctx)).toHaveLength(1);
		expect(moderatePost(quote(bob, followedCarla), ctx)).toHaveLength(0);
	});

	it.each<[name: string, create: (creator: typeof bob) => AppBskyEmbedRecord.View['record']]>([
		[
			'feed generator',
			(creator) => ({
				$type: 'app.bsky.feed.defs#generatorView',
				...m.feedGeneratorView({ creator, displayName: 'Clean', description: 'Spoiler Feed' }),
			}),
		],
		[
			'list',
			(creator) => ({
				$type: 'app.bsky.graph.defs#listView',
				...m.listView({ creator, name: 'Clean', description: 'Spoiler List' }),
			}),
		],
		[
			'starter pack',
			(creator) => ({
				$type: 'app.bsky.graph.defs#starterPackViewBasic',
				...m.starterPackViewBasic({ creator, name: 'Clean', description: 'Spoiler Pack' }),
			}),
		],
	])('matches the description of an embedded %s, unless its creator is excluded', (_name, create) => {
		const embedding = (creator: typeof bob) => {
			return postBy(bob, { embed: { $type: 'app.bsky.embed.record#view', record: create(creator) } });
		};
		const byFollowed = embedding(m.profileView({ handle: 'carla.test', viewer: followed }));
		const excludeFollowing = ctxWithWord('spoiler', { actorTarget: 'exclude-following' });

		expect(moderatePost(embedding(carla), ctxWithWord('spoiler'))).toHaveLength(1);
		expect(moderatePost(embedding(carla), ctxWithWord('spoiler', { targets: ['tag'] }))).toHaveLength(0);
		expect(moderatePost(embedding(carla), excludeFollowing)).toHaveLength(1);
		expect(moderatePost(byFollowed, excludeFollowing)).toHaveLength(0);
	});

	it.each<[name: string, embed: $type.enforce<AppBskyEmbedRecord.View>]>([
		[
			'a record that is not a post',
			{
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.embed.record#viewRecord',
					uri: 'at://did:web:carla.test/app.bsky.feed.post/fake',
					cid: m.FAKE_CID,
					author: carla,
					value: { $type: 'com.example.other', foo: 123 },
					indexedAt: m.FAKE_TIMESTAMP,
				},
			},
		],
		[
			'a starter pack with another record',
			{
				$type: 'app.bsky.embed.record#view',
				record: {
					$type: 'app.bsky.graph.defs#starterPackViewBasic',
					...m.starterPackViewBasic({ creator: carla, name: 'ignored' }),
					record: { $type: 'com.example.other' },
				},
			},
		],
		['a blocked quote', m.embedRecordBlockedView({ did: carla.did })],
		['a detached quote', m.embedRecordDetachedView({ uri: 'at://did:web:carla.test/app.bsky.feed.post/1' })],
		['a missing quote', m.embedRecordNotFoundView({ uri: 'at://did:web:carla.test/app.bsky.feed.post/1' })],
	])('does not match "undefined" in %s', (_name, embed) => {
		expect(moderatePost(postBy(bob, { embed }), ctxWithWord('undefined'))).toHaveLength(0);
	});
});

// #endregion

// #region external views

describe('withKeywordFilters on external views', () => {
	const base = {
		uri: 'https://example.com/item' as const,
		title: 'Clean title',
		description: 'Clean description',
	};

	const views: ExternalViewSubject[] = [
		{ $type: 'app.bsky.embed.external#viewExternal', ...base },
		{ $type: 'app.bsky.embed.external#viewArticle', ...base },
		{ $type: 'app.bsky.embed.external#viewArticlePublication', ...base },
		{ $type: 'app.bsky.embed.external#viewGallery', ...base, items: [] },
		{ $type: 'app.bsky.embed.external#viewLivestream', ...base, active: true },
	];

	it.each(views)('matches title and description on $$type with the view URI as subject', (view) => {
		const ctx = ctxWithWord('spoiler');

		expect(moderateExternalView(view, ctx)).toHaveLength(0);
		expect(moderateExternalView({ ...view, title: 'Big spoiler review' }, ctx)).toMatchObject([
			{ type: 'muted-keyword', subject: base.uri, source: { name: 'spoiler' } },
		]);
		expect(moderateExternalView({ ...view, description: 'Contains spoiler inside' }, ctx)).toMatchObject([
			{ type: 'muted-keyword', subject: base.uri, source: { name: 'spoiler' } },
		]);
	});

	it('matches gallery alt text and ignores items without alt', () => {
		const ctx = ctxWithWord('spoiler');

		const matching = moderateExternalView(
			{
				$type: 'app.bsky.embed.external#viewGallery',
				uri: 'https://example.com/gallery',
				title: 'Photos',
				description: 'Trip',
				items: [
					{
						$type: 'app.bsky.embed.external#viewGalleryImage',
						fullsize: 'https://example.com/0.jpg',
						thumbnail: 'https://example.com/0-thumb.jpg',
					},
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
		expect(matching).toMatchObject([{ type: 'muted-keyword', subject: 'https://example.com/gallery' }]);
	});

	it('honors exclude-following for the owner only, viewer ownership even without associatedProfiles, expiry, and tag-only filters', () => {
		// followed owner is exempted
		const fromFollowed = m.externalEmbedView({
			title: 'spoiler review',
			associatedRefs: [m.strongRef({ uri: `at://${bob.did}/site.standard.document/1` })],
			associatedProfiles: [carla, followedBob],
		}).external;
		expect(
			moderateExternalView(fromFollowed, ctxWithWord('spoiler', { actorTarget: 'exclude-following' })),
		).toHaveLength(0);
		expect(moderateExternalView(fromFollowed, ctxWithWord('spoiler'))).toHaveLength(1);

		// unrelated followed profile in associatedProfiles does NOT exempt an unfollowed owner
		const fromUnfollowed = m.externalEmbedView({
			title: 'spoiler review',
			associatedRefs: [m.strongRef({ uri: `at://${carla.did}/site.standard.document/1` })],
			associatedProfiles: [followedBob, carla],
		}).external;
		expect(
			moderateExternalView(fromUnfollowed, ctxWithWord('spoiler', { actorTarget: 'exclude-following' })),
		).toHaveLength(1);

		// viewer's own view is exempted even when associatedProfiles is omitted
		const ownViewNoProfiles = m.externalEmbedView({
			title: 'spoiler review',
			associatedRefs: [m.strongRef({ uri: 'at://did:web:alice.test/site.standard.document/1' })],
		}).external;
		expect(moderateExternalView(ownViewNoProfiles, ctxWithWord('spoiler'))).toHaveLength(0);

		// tag-only and expired filters do not match external views
		expect(moderateExternalView(fromFollowed, ctxWithWord('spoiler', { targets: ['tag'] }))).toHaveLength(0);
		expect(
			moderateExternalView(fromFollowed, ctxWithWord('spoiler', { expiresAt: '2000-01-01T00:00:00.000Z' })),
		).toHaveLength(0);
	});

	it('does not match card text again when the embedding post already checks it', () => {
		const embed = m.externalEmbedView({ title: 'spoiler review' });
		const post = m.postView({ record: m.post({ text: 'read this' }), author: bob, embed });
		const quote: AppBskyEmbedRecord.ViewRecord = {
			uri: post.uri,
			cid: post.cid,
			author: bob,
			value: post.record,
			embeds: [embed],
			indexedAt: post.indexedAt,
		};
		const ctx = ctxWithWord('spoiler');

		for (const parent of [post, quote]) {
			expect(moderatePost(parent, ctx)).toMatchObject([{ type: 'muted-keyword' }]);
			expect(moderateExternalView(embed.external, ctx, { post: parent })).toHaveLength(0);
		}
		expect(moderateExternalView(embed.external, ctx)).toHaveLength(1);
	});

	it('still matches hydrated text and gallery alts that the embedding post does not check', () => {
		const post = m.postView({
			record: m.post({ text: 'look' }),
			author: bob,
			embed: m.externalEmbedView({ title: 'Photos', description: 'Trip' }),
		});
		const gallery: ExternalViewSubject = {
			$type: 'app.bsky.embed.external#viewGallery',
			uri: 'https://example.com/gallery',
			title: 'Photos',
			description: 'Trip',
			items: [
				{
					$type: 'app.bsky.embed.external#viewGalleryImage',
					alt: 'spoiler scene',
					fullsize: 'https://example.com/0.jpg',
					thumbnail: 'https://example.com/0-thumb.jpg',
				},
			],
		};
		const ctx = ctxWithWord('spoiler');

		expect(moderatePost(post, ctx)).toHaveLength(0);
		expect(moderateExternalView(gallery, ctx, { post })).toHaveLength(1);
		expect(
			moderateExternalView({ ...gallery, title: 'spoiler photos', items: [] }, ctx, { post }),
		).toHaveLength(1);
	});

	it('uses the embedding post’s author for viewer ownership and exclude-following', () => {
		// differs from the post's card text, so only author-based exemptions can suppress it
		const view = m.externalEmbedView({
			title: 'spoiler review',
			associatedRefs: [m.strongRef({ uri: 'at://did:web:carla.test/site.standard.document/1' })],
		}).external;
		const record = m.post({ text: 'read this' });
		const own = m.postView({ record, author: m.profileView({ handle: 'alice.test' }) });
		const byFollowed = m.postView({ record, author: followedBob });
		const byUnfollowed = m.postView({ record, author: bob });
		const excludeFollowing = ctxWithWord('spoiler', { actorTarget: 'exclude-following' });

		expect(moderateExternalView(view, ctxWithWord('spoiler'), { post: own })).toHaveLength(0);
		expect(moderateExternalView(view, excludeFollowing, { post: byFollowed })).toHaveLength(0);
		expect(moderateExternalView(view, excludeFollowing, { post: byUnfollowed })).toHaveLength(1);
	});
});

// #endregion

// #region notifications feature

const notificationContext = (value: string, flags: number = KeywordFilterFlags.ApplyContent) => {
	return createModerationContext({
		viewerDid: 'did:web:alice.test',
		features: [
			withKeywordFilters([{ pattern: createKeywordPattern({ value, whole: true }), flags }], {
				notifications: true,
			}),
		],
	});
};

describe('withKeywordFilters on notifications', () => {
	it('ignores notifications unless enabled', () => {
		const notification = m.replyNotification({ author: bob, record: m.post({ text: 'a spoiler' }) });

		expect(moderateNotification(notification, ctxWithWord('spoiler'))).toHaveLength(0);

		const decision = moderateNotification(notification, notificationContext('spoiler'));
		expect(decision).toMatchObject([{ type: 'muted-keyword', subject: notification.uri }]);
		expect(summarizeDecision(decision)).toEqual({ content: { filter: true, cover: 'always' } });
	});

	it('matches tags and raw embeds, and skips records that are not posts', () => {
		const ctx = notificationContext('spoiler');
		const tagged = m.replyNotification({ author: bob, record: m.post({ text: 'hi', tags: ['spoiler'] }) });
		const linked = m.replyNotification({
			author: bob,
			record: m.post({
				text: 'hi',
				embed: m.rawExternalEmbed({ title: 'spoiler review' }),
			}),
		});

		expect(moderateNotification(tagged, ctx)).toHaveLength(1);
		expect(moderateNotification(linked, ctx)).toHaveLength(1);
		expect(
			moderateNotification(
				{ ...tagged, reason: 'like', record: { $type: 'app.bsky.feed.like', text: 'spoiler' } },
				ctx,
			),
		).toHaveLength(0);
	});

	it('honors exclude-following and viewer ownership', () => {
		const record = m.post({ text: 'a spoiler' });
		const ctx = notificationContext(
			'spoiler',
			KeywordFilterFlags.ApplyContent | KeywordFilterFlags.NoFollowing,
		);

		expect(moderateNotification(m.replyNotification({ author: followedBob, record }), ctx)).toHaveLength(0);
		expect(moderateNotification(m.replyNotification({ author: bob, record }), ctx)).toHaveLength(1);
		expect(
			moderateNotification(
				m.replyNotification({ author: m.profileView({ handle: 'alice.test' }), record }),
				ctx,
			),
		).toHaveLength(0);
	});
});

// #endregion
