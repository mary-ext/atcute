import type { $type } from '@atcute/lexicons';

import { describe, expect, it } from 'vitest';

import type {
	AppBskyEmbedExternal,
	AppBskyEmbedImages,
	AppBskyEmbedRecord,
	AppBskyFeedDefs,
	AppBskyFeedPost,
} from '../lexicons/index.ts';

import { type RecordEmbed, unwrapEmbed, unwrapQuoteEmbed, unwrapRawEmbed } from './embeds.ts';

const CID = 'bafyreiclp443lavogvhj3d2ob2cxbfuscni2k5jk7bebjzg7khl3esabwq';
const POST_URI = 'at://did:web:bob.test/app.bsky.feed.post/1';
const FEED_URI = 'at://did:web:bob.test/app.bsky.feed.generator/1';

describe('unwrapRawEmbed', () => {
	const media: $type.enforce<AppBskyEmbedImages.Main> = { $type: 'app.bsky.embed.images', images: [] };
	const record: $type.enforce<AppBskyEmbedRecord.Main> = {
		$type: 'app.bsky.embed.record',
		record: { uri: POST_URI, cid: CID },
	};

	it.each<[name: string, embed: AppBskyFeedPost.Main['embed'], expected: object]>([
		['no embed', undefined, { media: undefined, record: undefined }],
		['media', media, { media, record: undefined }],
		['a record', record, { media: undefined, record }],
		['a record with media', { $type: 'app.bsky.embed.recordWithMedia', record, media }, { media, record }],
	])('unwraps %s', (_name, embed, expected) => {
		expect(unwrapRawEmbed(embed)).toStrictEqual(expected);
	});
});

describe('unwrapEmbed', () => {
	const media: $type.enforce<AppBskyEmbedExternal.View> = {
		$type: 'app.bsky.embed.external#view',
		external: { uri: 'https://example.com', title: 'Example', description: '' },
	};
	const notFound: $type.enforce<AppBskyEmbedRecord.ViewNotFound> = {
		$type: 'app.bsky.embed.record#viewNotFound',
		uri: POST_URI,
		notFound: true,
	};
	const record: $type.enforce<AppBskyEmbedRecord.View> = {
		$type: 'app.bsky.embed.record#view',
		record: notFound,
	};

	it.each<[name: string, embed: AppBskyFeedDefs.PostView['embed'], expected: object]>([
		['no embed', undefined, { media: undefined, record: undefined }],
		['media', media, { media, record: undefined }],
		['a record', record, { media: undefined, record: notFound }],
		[
			'a record with media',
			{ $type: 'app.bsky.embed.recordWithMedia#view', record, media },
			{ media, record: notFound },
		],
	])('unwraps %s', (_name, embed, expected) => {
		expect(unwrapEmbed(embed)).toStrictEqual(expected);
	});
});

type RecordUri = typeof POST_URI | typeof FEED_URI;

const blocked = (uri: RecordUri): RecordEmbed => ({
	$type: 'app.bsky.embed.record#viewBlocked',
	uri,
	blocked: true,
	author: { did: 'did:web:bob.test' },
});
const detached = (uri: RecordUri): RecordEmbed => ({
	$type: 'app.bsky.embed.record#viewDetached',
	uri,
	detached: true,
});
const notFound = (uri: RecordUri): RecordEmbed => ({
	$type: 'app.bsky.embed.record#viewNotFound',
	uri,
	notFound: true,
});

describe('unwrapQuoteEmbed', () => {
	const author = { did: 'did:web:bob.test', handle: 'bob.test' } as const;

	it('returns quoted posts', () => {
		const quote: RecordEmbed = {
			$type: 'app.bsky.embed.record#viewRecord',
			uri: POST_URI,
			cid: CID,
			author,
			value: { $type: 'app.bsky.feed.post', text: 'hi', createdAt: '2026-01-01T00:00:00.000Z' },
			indexedAt: '2026-01-01T00:00:00.000Z',
		};

		expect(unwrapQuoteEmbed(quote)).toBe(quote);
	});

	it.each([
		['blocked', blocked],
		['detached', detached],
		['missing', notFound],
	])('returns %s records only if they were posts', (_name, create) => {
		const post = create(POST_URI);

		expect(unwrapQuoteEmbed(post)).toBe(post);
		expect(unwrapQuoteEmbed(create(FEED_URI))).toBeUndefined();
	});

	it('ignores missing embeds and other records', () => {
		const feed: RecordEmbed = {
			$type: 'app.bsky.feed.defs#generatorView',
			uri: FEED_URI,
			cid: CID,
			did: author.did,
			creator: author,
			displayName: 'Feed',
			indexedAt: '2026-01-01T00:00:00.000Z',
		};

		expect(unwrapQuoteEmbed(undefined)).toBeUndefined();
		expect(unwrapQuoteEmbed(feed)).toBeUndefined();
	});
});
