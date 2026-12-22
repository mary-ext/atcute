import type { ComAtprotoRepoApplyWrites } from '@atcute/atproto';
import type { AppBskyEmbedRecord, AppBskyFeedDefs, AppBskyFeedPost } from '@atcute/bluesky';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { Client } from '@atcute/client';
import type { Blob as AtBlob, Did } from '@atcute/lexicons';
import * as TID from '@atcute/tid';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type ComposedPost, type PostEmbed, createThread, publishThread } from './index.ts';

const AUTHOR: Did = 'did:web:alice.test';
const CREATED_AT = '2026-01-01T00:00:00.000Z';

const ROOT = { uri: 'at://did:web:bob.test/app.bsky.feed.post/root', cid: 'root-cid' } as const;
const PARENT = { uri: 'at://did:web:bob.test/app.bsky.feed.post/parent', cid: 'parent-cid' } as const;

const BLOB: AtBlob = {
	$type: 'blob',
	ref: { $link: 'bafkreieg74vbe3b5xyro3mcflzm2mb5yf525myeu2bgcif35kopii4eh5m' },
	mimeType: 'image/png',
	size: 3,
};

// #region helpers

const text = (value: string): ComposedPost => ({ content: { text: value } });

const postsOf = (writes: ComAtprotoRepoApplyWrites.Create[]) => {
	return writes
		.filter((write) => write.collection === 'app.bsky.feed.post')
		.map((write) => ({
			uri: `at://${AUTHOR}/app.bsky.feed.post/${write.rkey}`,
			rkey: write.rkey!,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed by the collection above
			record: write.value as unknown as AppBskyFeedPost.Main,
		}));
};

/** computes the CID a PDS would give to a record it received as JSON */
const cidOverJson = async (record: AppBskyFeedPost.Main): Promise<string> => {
	const bytes = CBOR.encode(JSON.parse(JSON.stringify(record)));
	return CID.toString(await CID.create(0x71, bytes));
};

const createClient = (responses: Record<string, unknown>) => {
	const requests: { method: string; url: URL; body: unknown; signal: unknown }[] = [];

	const client = new Client({
		handler: async (pathname, init) => {
			const url = new URL(pathname, 'https://pds.test');
			const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
			requests.push({ method: init.method!, url, body, signal: init.signal });

			const response = responses[url.pathname.slice('/xrpc/'.length)];
			return response !== undefined
				? Response.json(response)
				: Response.json({ error: 'MethodNotImplemented' }, { status: 501 });
		},
	});

	return { client, requests };
};

const postView = (record: Partial<AppBskyFeedPost.Main> = {}): AppBskyFeedDefs.PostView => ({
	...PARENT,
	author: { did: 'did:web:bob.test', handle: 'bob.test' },
	indexedAt: CREATED_AT,
	record: { $type: 'app.bsky.feed.post', text: 'parent', createdAt: CREATED_AT, ...record },
});

const createEmbed = async (embed: PostEmbed, client?: Client): Promise<AppBskyFeedPost.Main> => {
	const writes = await createThread({ client, author: AUTHOR, posts: [{ ...text('hi'), embed }] });
	return postsOf(writes)[0]!.record;
};

// #endregion

describe('createThread', () => {
	it('creates a single post', async () => {
		const facets = [
			{
				index: { byteStart: 0, byteEnd: 5 },
				features: [{ $type: 'app.bsky.richtext.facet#tag' as const, tag: 'hello' }],
			},
		];

		const writes = await createThread({
			author: AUTHOR,
			createdAt: CREATED_AT,
			languages: ['en'],
			posts: [{ content: { text: 'hello', facets } }],
		});

		expect(writes).toEqual([
			{
				$type: 'com.atproto.repo.applyWrites#create',
				collection: 'app.bsky.feed.post',
				rkey: expect.any(String),
				value: { $type: 'app.bsky.feed.post', createdAt: CREATED_AT, text: 'hello', facets, langs: ['en'] },
			},
		]);
	});

	it('replies to the previous post, under the first one', async () => {
		const writes = await createThread({
			author: AUTHOR,
			createdAt: CREATED_AT,
			languages: ['en'],
			posts: [text('one'), { ...text('two'), languages: ['ja'] }, text('three')],
		});
		const [one, two, three] = postsOf(writes);

		const oneRef = { uri: one!.uri, cid: await cidOverJson(one!.record) };
		const twoRef = { uri: two!.uri, cid: await cidOverJson(two!.record) };

		expect(one!.record.reply).toBeUndefined();
		expect(two!.record.reply).toEqual({ root: oneRef, parent: oneRef });
		expect(three!.record.reply).toEqual({ root: oneRef, parent: twoRef });

		expect([one, two, three].map((post) => post!.record.langs)).toEqual([['en'], ['ja'], ['en']]);
	});

	it('gives every post its own increasing timestamp and record key', async () => {
		const start = Date.parse(CREATED_AT);
		const posts = postsOf(
			await createThread({ author: AUTHOR, createdAt: start, posts: [text('1'), text('2'), text('3')] }),
		);

		expect(posts.map((post) => Date.parse(post.record.createdAt))).toEqual([start, start + 1, start + 2]);
		expect(posts.map((post) => TID.parse(post.rkey).timestamp)).toEqual(
			[start, start + 1, start + 2].map((ms) => ms * 1_000),
		);
	});

	it('rejects invalid creation dates', async () => {
		await expect(
			createThread({ author: AUTHOR, createdAt: 'yesterday', posts: [text('hi')] }),
		).rejects.toThrow('createdAt');
	});

	describe('without a creation date', () => {
		beforeEach(() => {
			vi.useFakeTimers({ now: Date.parse('2030-01-01T00:00:00.000Z') });
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it('does not reuse timestamps across threads made at the same time', async () => {
			const thread = { author: AUTHOR, posts: [text('1'), text('2')] };
			const posts = [...postsOf(await createThread(thread)), ...postsOf(await createThread(thread))];
			const timestamps = posts.map((post) => Date.parse(post.record.createdAt));

			expect(timestamps[0]).toBe(Date.now());
			expect(new Set(timestamps).size).toBe(4);
			expect(timestamps).toEqual(timestamps.toSorted((a, b) => a - b));
		});
	});
});

const viewRecord = (view: AppBskyFeedDefs.PostView): AppBskyEmbedRecord.ViewRecord => ({
	uri: view.uri,
	cid: view.cid,
	author: view.author,
	value: view.record,
	indexedAt: view.indexedAt,
});

describe('replies', () => {
	it.each([
		['a post view', (view: AppBskyFeedDefs.PostView) => view],
		['an embedded record view', viewRecord],
	])('replies to %s', async (_name, wrap) => {
		const topLevel = wrap(postView());
		const nested = wrap(postView({ reply: { root: ROOT, parent: ROOT } }));

		const replyTo = async (reply: typeof topLevel) => {
			const writes = await createThread({ author: AUTHOR, reply, posts: [text('1'), text('2')] });
			return postsOf(writes);
		};

		const [first] = await replyTo(topLevel);
		expect(first!.record.reply).toEqual({ root: PARENT, parent: PARENT });

		const [one, two] = await replyTo(nested);
		expect(one!.record.reply).toEqual({ root: ROOT, parent: PARENT });
		expect(two!.record.reply).toEqual({
			root: ROOT,
			parent: { uri: one!.uri, cid: await cidOverJson(one!.record) },
		});
	});

	it('looks up a post given by its URI', async () => {
		const { client, requests } = createClient({ 'app.bsky.feed.getPosts': { posts: [postView()] } });
		const writes = await createThread({ client, author: AUTHOR, reply: PARENT.uri, posts: [text('hi')] });

		expect(postsOf(writes)[0]!.record.reply).toEqual({ root: PARENT, parent: PARENT });
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url.searchParams.getAll('uris')).toEqual([PARENT.uri]);
	});

	it('fails if the post does not exist', async () => {
		const { client } = createClient({ 'app.bsky.feed.getPosts': { posts: [] } });

		await expect(
			createThread({ client, author: AUTHOR, reply: PARENT.uri, posts: [text('hi')] }),
		).rejects.toMatchObject({ error: 'NotFound' });
	});

	it('needs a client to look up a URI', async () => {
		await expect(createThread({ author: AUTHOR, reply: PARENT.uri, posts: [text('hi')] })).rejects.toThrow(
			'ComposedThread.reply requires supplying Client instance',
		);
	});
});

describe('threadgates', () => {
	it('gates only the first post', async () => {
		const writes = await createThread({
			author: AUTHOR,
			createdAt: CREATED_AT,
			gate: { follows: true, mentions: true, listUris: ['at://did:web:alice.test/app.bsky.graph.list/1'] },
			posts: [text('1'), text('2')],
		});

		expect(writes.map((write) => write.collection)).toEqual([
			'app.bsky.feed.post',
			'app.bsky.feed.threadgate',
			'app.bsky.feed.post',
		]);
		// a threadgate has to use the record key of the post it applies to
		expect(writes[1]!.rkey).toBe(writes[0]!.rkey);
		expect(writes[1]!.value).toEqual({
			$type: 'app.bsky.feed.threadgate',
			createdAt: CREATED_AT,
			post: `at://${AUTHOR}/app.bsky.feed.post/${writes[0]!.rkey}`,
			allow: [
				{ $type: 'app.bsky.feed.threadgate#followingRule' },
				{ $type: 'app.bsky.feed.threadgate#mentionRule' },
				{
					$type: 'app.bsky.feed.threadgate#listRule',
					list: 'at://did:web:alice.test/app.bsky.graph.list/1',
				},
			],
		});
	});

	it('denies all replies if nobody is allowed', async () => {
		const writes = await createThread({ author: AUTHOR, gate: {}, posts: [text('1')] });

		// leaving out `allow` would let anyone reply
		expect(writes[1]!.value).toMatchObject({ allow: [] });
	});

	it('cannot gate a reply', async () => {
		await expect(
			createThread({ author: AUTHOR, reply: postView(), gate: {}, posts: [text('1')] }),
		).rejects.toThrow('mutually exclusive');
	});
});

const external = (thumbnail?: Blob | AtBlob): PostEmbed => ({
	media: { type: 'external', uri: 'https://example.com', title: 'Example', thumbnail },
});

describe('embeds', () => {
	const file = new Blob(['png'], { type: 'image/png' });
	const aspectRatio = { width: 3, height: 2 };

	const images = (blob: Blob | AtBlob): PostEmbed => ({
		media: { type: 'image', images: [{ blob, alt: 'a cat', aspectRatio }, { blob }] },
	});
	const video = (blob: Blob | AtBlob): PostEmbed => ({ media: { type: 'video', blob, aspectRatio } });

	it('ignores an empty embed', async () => {
		expect((await createEmbed({})).embed).toBeUndefined();
	});

	it('creates media embeds from uploaded blobs', async () => {
		expect((await createEmbed(images(BLOB))).embed).toEqual({
			$type: 'app.bsky.embed.images',
			images: [
				{ image: BLOB, alt: 'a cat', aspectRatio },
				{ image: BLOB, alt: '' },
			],
		});
		expect((await createEmbed(video(BLOB))).embed).toEqual({
			$type: 'app.bsky.embed.video',
			video: BLOB,
			alt: '',
			aspectRatio,
		});
		expect((await createEmbed(external(BLOB))).embed).toEqual({
			$type: 'app.bsky.embed.external',
			external: { uri: 'https://example.com', title: 'Example', description: '', thumb: BLOB },
		});
		expect((await createEmbed(external())).embed).toEqual({
			$type: 'app.bsky.embed.external',
			external: { uri: 'https://example.com', title: 'Example', description: '' },
		});
	});

	it.each<[name: string, create: (blob: Blob | AtBlob) => PostEmbed, uploads: number]>([
		['images', images, 2],
		['a video', video, 1],
		['a thumbnail', external, 1],
	])('uploads %s, which needs a client', async (_name, create, uploads) => {
		const { client, requests } = createClient({ 'com.atproto.repo.uploadBlob': { blob: BLOB } });

		// uploaded blobs take the place of the files
		const expected = await createEmbed(create(BLOB));
		expect((await createEmbed(create(file), client)).embed).toEqual(expected.embed);

		expect(requests).toHaveLength(uploads);
		expect(requests.every((request) => request.body === file)).toBe(true);

		await expect(createEmbed(create(file))).rejects.toThrow('requires supplying Client instance');
	});

	it('applies self-labels from the media', async () => {
		const media = { type: 'image' as const, images: [{ blob: BLOB }] };

		expect((await createEmbed({ media: { ...media, labels: ['porn', 'nudity'] } })).labels).toEqual({
			$type: 'com.atproto.label.defs#selfLabels',
			values: [{ val: 'porn' }, { val: 'nudity' }],
		});
		expect((await createEmbed({ media: { ...media, labels: [] } })).labels).toBeUndefined();
	});

	it('combines a record with media', async () => {
		const record = { type: 'quote' as const, ...PARENT };
		const quote = { $type: 'app.bsky.embed.record', record: PARENT };

		expect((await createEmbed({ record })).embed).toEqual(quote);
		expect((await createEmbed({ record, ...images(BLOB) })).embed).toMatchObject({
			$type: 'app.bsky.embed.recordWithMedia',
			record: quote,
			media: { $type: 'app.bsky.embed.images' },
		});
	});

	it.each([
		['quote', 'app.bsky.feed.getPosts', 'uris', { posts: [postView()] }],
		['feed', 'app.bsky.feed.getFeedGenerator', 'feed', { view: { cid: PARENT.cid } }],
		['list', 'app.bsky.graph.getList', 'list', { list: { cid: PARENT.cid } }],
		['starterpack', 'app.bsky.graph.getStarterPack', 'starterPack', { starterPack: { cid: PARENT.cid } }],
	] as const)('looks up the CID of a %s, which needs a client', async (type, method, param, response) => {
		const { client, requests } = createClient({ [method]: response });
		const embed = { record: { type, uri: PARENT.uri } };

		expect((await createEmbed(embed, client)).embed).toEqual({
			$type: 'app.bsky.embed.record',
			record: PARENT,
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url.pathname).toBe(`/xrpc/${method}`);
		expect(requests[0]!.url.searchParams.get(param)).toBe(PARENT.uri);

		await expect(createEmbed(embed)).rejects.toThrow('requires supplying Client instance');
	});
});

describe('publishThread', () => {
	it('writes the entire thread at once', async () => {
		const { client, requests } = createClient({ 'com.atproto.repo.applyWrites': {} });
		const { signal } = new AbortController();

		const writes = await publishThread(client, { author: AUTHOR, signal, posts: [text('1'), text('2')] });

		expect(writes).toHaveLength(2);
		expect(requests).toEqual([
			{
				method: 'post',
				url: new URL('https://pds.test/xrpc/com.atproto.repo.applyWrites'),
				body: { repo: AUTHOR, writes: JSON.parse(JSON.stringify(writes)) },
				signal,
			},
		]);
	});

	it('fails if the write is rejected', async () => {
		const { client } = createClient({});

		await expect(publishThread(client, { author: AUTHOR, posts: [text('1')] })).rejects.toMatchObject({
			error: 'MethodNotImplemented',
		});
	});
});
