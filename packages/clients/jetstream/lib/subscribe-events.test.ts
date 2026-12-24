import { once } from 'node:events';
import { createServer } from 'node:http';

import { FAST_BACKOFF, play, startServer } from '@atcute/internal-test-ws';
import { literal, object, record, string, tidString } from '@atcute/lexicons/validations';

import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

// captured from jetstream.us-east.bsky.network
import capturedFrames from './_test-util/captured-frames.json' with { type: 'json' };
import type { CommitEvent, IdentityEvent, JetstreamEvent } from './events.ts';
import { toTimestamp } from './position.ts';
import { type EventSubscription, type SubscribeEventsOptions, subscribeEvents } from './subscribe-events.ts';

const ALICE = 'did:web:alice.test';
const BOB = 'did:web:bob.test';
const CID = 'bafyreidwaivazkwu67xztlmuobx35hs2lnfh3kolmgfmucldvhd3sgzcqi';

const post = record(tidString(), object({ $type: literal('com.example.post'), text: string() }));
const like = record(tidString(), object({ $type: literal('com.example.like'), subject: string() }));

/** timestamp of an event, one second apart */
const START = Date.parse('2026-12-24T12:00:00Z');
const stampOf = (seq: number) => (START + seq * 1_000) * 1_000 + 7;
const timeOf = (seq: number) => new Date(START + seq * 1_000).toISOString().replace('Z', '007Z');

const frame = (type: string, payload: Record<string, unknown>): string => {
	return JSON.stringify({
		$type: 'message',
		payload: { $type: `network.bsky.jetstream.subscribeEvents#${type}`, ...payload },
	});
};

const envelope = (seq: number, did = ALICE, stamp = seq) => {
	return { seq, did, time: timeOf(stamp), witnessedAt: timeOf(stamp) };
};

const commit = (seq: number, overrides: Record<string, unknown> = {}): string => {
	return frame('commit', {
		...envelope(seq),
		rev: '3l3qo2vutsw2b',
		operation: 'create',
		collection: 'com.example.post',
		rkey: '3l3qo2vuowo2b',
		cid: CID,
		record: { $type: 'com.example.post', text: `post ${seq}` },
		...overrides,
	});
};

/** from a server that doesn't send when it saw an event */
const legacy = (seq: number) => commit(seq, { witnessedAt: undefined });

const sync = (seq: number, did = ALICE): string => {
	const upstream = { did, rev: '3l3qo2vutsw2b', seq: 1, time: timeOf(seq), blocks: { $bytes: '' } };
	return frame('sync', { ...envelope(seq, did), sync: upstream });
};

const identity = (seq: number, did = ALICE): string => {
	return frame('identity', { ...envelope(seq, did), identity: { did, seq: 1, time: timeOf(seq) } });
};

const info = (name: string) => frame('info', { name });
const error = (name: string) => JSON.stringify({ $type: 'error', error: name, message: 'go away' });

const take = async <T>(stream: AsyncIterable<T>, count: number): Promise<T[]> => {
	const events: T[] = [];

	for await (const event of stream) {
		if (events.push(event) === count) {
			break;
		}
	}

	return events;
};

/** takes `count` events off a scripted server; gives them along with the cursor of each connection */
const run = async (script: string[][], count: number, options?: Partial<SubscribeEventsOptions>) => {
	await using server = await startServer();
	const stream = subscribeEvents({ service: server.url, backoff: FAST_BACKOFF, ...options });

	const [events, cursors] = await Promise.all([take(stream, count), play(server, script)]);
	return { events, seqs: events.map((event) => event.seq), cursors };
};

const operationsOf = (events: JetstreamEvent[]) => {
	return events.map((event) => (event.kind === 'commit' ? event.operation : event.kind));
};

afterEach(() => void vi.useRealTimers());

describe('events', () => {
	it.each(Object.entries(capturedFrames))('normalizes a captured %s frame', async (_name, captured) => {
		const { $type, ...payload } = captured.payload;
		const onInvalidMessage = vi.fn();
		const { events } = await run([[JSON.stringify(captured), commit(3e10)]], 1, { onInvalidMessage });

		expect(onInvalidMessage).not.toHaveBeenCalled();
		expect(events[0]).toMatchObject({
			kind: $type.slice($type.indexOf('#') + 1),
			cursor: toTimestamp(payload.witnessedAt),
			...payload,
		});
	});

	it('identifies records by their AT-URI', async () => {
		const { events } = await run([[commit(1)]], 1);

		expect(events).toEqual([
			{
				kind: 'commit',
				operation: 'create',
				cursor: stampOf(1),
				...envelope(1),
				collection: 'com.example.post',
				rkey: '3l3qo2vuowo2b',
				uri: `at://${ALICE}/com.example.post/3l3qo2vuowo2b`,
				rev: '3l3qo2vutsw2b',
				cid: CID,
				record: { $type: 'com.example.post', text: 'post 1' },
			},
		]);
	});

	it('falls back to sequences on servers that do not send when they saw an event', async () => {
		const { events } = await run([[commit(1, { witnessedAt: undefined })]], 1);

		expect(events[0]).toMatchObject({ cursor: 1, seq: 1 });
	});

	it.each([
		['a missing cid', { cid: undefined }],
		['a missing record', { record: undefined }],
	])('skips commits with %s', async (_name, overrides) => {
		const onInvalidMessage = vi.fn();
		const { seqs, cursors } = await run([[commit(1, overrides), commit(2)]], 1, { onInvalidMessage });

		expect(seqs).toEqual([2]);
		expect(cursors).toEqual([null]);
		expect(onInvalidMessage).toHaveBeenCalledExactlyOnceWith(
			expect.any(TypeError),
			expect.objectContaining({ seq: 1 }),
		);
	});

	it('skips unknown operations', async () => {
		const { seqs } = await run([[commit(1, { operation: 'rename' }), commit(2)]], 1);
		expect(seqs).toEqual([2]);
	});

	it('leaves out duplicates', async () => {
		const { seqs } = await run([[1, 2, 2, 1, 3].map((seq) => commit(seq))], 3);
		expect(seqs).toEqual([1, 2, 3]);
	});

	it('passes on notices', async () => {
		const onInfo = vi.fn();
		await run([[info('OutdatedCursor'), commit(1)]], 1, { onInfo });

		expect(onInfo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'OutdatedCursor' }));
	});
});

describe('resyncs', () => {
	const replayed = (seq: number, did = ALICE) => commit(seq, envelope(seq, did, 10));

	const frames = [
		commit(9),
		sync(10),
		replayed(11),
		replayed(12),
		// a different repository at the same instant
		replayed(13, BOB),
		commit(14),
	];

	it.each<{ kinds?: ('commit' | 'sync')[]; expected: string[] }>([
		{ kinds: ['commit'], expected: ['create', 'resync', 'resync', 'create', 'create'] },
		{ kinds: undefined, expected: ['create', 'sync', 'resync', 'resync', 'create', 'create'] },
	])('are told apart from new records, with kinds: $kinds', async ({ kinds, expected }) => {
		const { events } = await run([frames], expected.length, { kinds });
		expect(operationsOf(events)).toEqual(expected);
	});

	it('are told apart after reconnecting in the middle of one', async () => {
		const { events } = await run(
			[
				[sync(10), replayed(11)],
				[replayed(12), commit(13)],
			],
			3,
			{
				kinds: ['commit'],
			},
		);

		expect(operationsOf(events)).toEqual(['resync', 'resync', 'create']);
	});
});

const requestOf = async (options: Partial<SubscribeEventsOptions>) => {
	await using server = await startServer();
	await using stream = subscribeEvents({ service: server.url, ...options });

	void stream.next();
	const { url } = await server.accept();
	return [...url.searchParams].map(([name, value]) => `${name}=${value}`);
};

describe('filters', () => {
	it.each<{ name: string; options: Partial<SubscribeEventsOptions>; query: string[] }>([
		{ name: 'nothing by default', options: {}, query: [] },
		{
			name: 'every filter, along with sync events to detect resyncs',
			options: {
				collections: [{ mainSchema: post }, 'com.example.feed.*'],
				dids: [ALICE],
				kinds: ['commit'],
				maxMessageSizeBytes: 4096,
			},
			query: [
				'collections=com.example.post',
				'collections=com.example.feed.*',
				`dids=${ALICE}`,
				'kinds=commit',
				'kinds=sync',
				'maxMessageSizeBytes=4096',
			],
		},
		{ name: 'just the kinds without commits', options: { kinds: ['account'] }, query: ['kinds=account'] },
	])('sends $name', async ({ options, query }) => {
		await expect(requestOf(options)).resolves.toEqual(query);
	});

	it('leaves out events that were not asked for', async () => {
		const { seqs } = await run(
			[[commit(1, { collection: 'com.example.like' }), commit(2, { did: BOB }), identity(3), commit(4)]],
			1,
			{ collections: ['com.example.post'], dids: [ALICE], kinds: ['commit'] },
		);

		expect(seqs).toEqual([4]);
	});

	it('validates records, skipping invalid ones', async () => {
		const onInvalidRecord = vi.fn();
		const { seqs } = await run(
			[
				[
					commit(1, { operation: 'update', record: { $type: 'com.example.post', text: 42 } }),
					commit(2, { operation: 'delete', cid: undefined, record: undefined }),
					commit(3, { collection: 'com.example.other', record: { anything: 'goes' } }),
					commit(4),
				],
			],
			3,
			{ collections: [post, 'com.example.*'], onInvalidRecord },
		);

		expect(seqs).toEqual([2, 3, 4]);
		expect(onInvalidRecord).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ name: 'ValidationError' }),
			expect.objectContaining({ operation: 'update', uri: `at://${ALICE}/com.example.post/3l3qo2vuowo2b` }),
		);
	});

	it.each<[string, Partial<SubscribeEventsOptions>, new () => Error]>([
		['empty collections', { collections: [] }, RangeError],
		['empty kinds', { kinds: [] }, RangeError],
		['collections without commits', { collections: ['com.example.post'], kinds: ['identity'] }, TypeError],
		['an invalid service', { service: 'nope' }, TypeError],
		['no services', { service: [] }, RangeError],
	])('throws on %s', (_name, options, expected) => {
		expect(() => subscribeEvents({ service: 'ws://test', ...options })).toThrow(expected);
	});

	it('waits for DIDs instead of receiving everything, if there are none', async () => {
		await using server = await startServer();
		await using stream = subscribeEvents({ service: server.url, dids: [] });

		const first = stream.next();
		const accepted = server.accept();
		stream.update({ dids: [BOB] });

		const { socket, url } = await accepted;
		expect(url.searchParams.getAll('dids')).toEqual([BOB]);
		socket.send(commit(1, { did: BOB }));
		await expect(first).resolves.toMatchObject({ value: { did: BOB } });
	});

	it('can be updated while an event is being handled, without repeating it', async () => {
		await using server = await startServer();
		await using stream = subscribeEvents({ service: server.url, dids: [ALICE] });

		const first = stream.next();
		const before = await server.accept();
		before.socket.send(commit(1));
		await first;
		stream.update({ dids: [ALICE, BOB] });

		const second = stream.next();
		const after = await server.accept();
		expect([...after.url.searchParams]).toEqual([
			['cursor', '1'],
			['dids', ALICE],
			['dids', BOB],
		]);
		after.socket.send(commit(1));
		after.socket.send(commit(2, { did: BOB }));
		await expect(second).resolves.toMatchObject({ value: { seq: 2, did: BOB } });
	});

	it('can be updated before the first event, without missing any', async () => {
		await using server = await startServer();
		const onOpen = vi.fn();
		await using stream = subscribeEvents({ service: server.url, dids: [ALICE], onOpen });

		const openedAt = Date.now();
		void stream.next();
		await server.accept();
		await vi.waitUntil(() => onOpen.mock.calls.length > 0);
		stream.update({ dids: [BOB] });

		const { url } = await server.accept();
		const cursor = Number(url.searchParams.get('cursor')) / 1_000;
		expect(cursor).toBeGreaterThanOrEqual(openedAt - 10_000);
		expect(cursor).toBeLessThan(openedAt);
	});
});

describe('resuming', () => {
	it('reconnects from sequences, and exposes a cursor for any instance', async () => {
		await using server = await startServer();
		await using stream = subscribeEvents({ service: server.url, backoff: FAST_BACKOFF, cursor: stampOf(0) });
		expect(stream.cursor).toBe(stampOf(0));

		const [events, cursors] = await Promise.all([
			(async () => [await stream.next(), await stream.next(), await stream.next()])(),
			play(server, [
				[commit(1), commit(2)],
				[commit(2), commit(3)],
			]),
		]);

		expect(events.map(({ value }) => value?.seq)).toEqual([1, 2, 3]);
		expect(cursors).toEqual([String(stampOf(0)), '2']);
		// the third is still being handled
		expect(stream.cursor).toBe(stampOf(2));
	});

	it('does not miss events when disconnected before the first one', async () => {
		const openedAt = Date.now();
		const { cursors } = await run([[], [commit(1)]], 1);

		expect(cursors[0]).toBeNull();
		expect(Number(cursors[1]) / 1_000).toBeGreaterThanOrEqual(openedAt - 10_000);
		expect(Number(cursors[1]) / 1_000).toBeLessThan(openedAt);
	});

	it.each([
		{ name: 'being too slow', data: error('ConsumerTooSlow') },
		{ name: 'an internal error', data: error('InternalError') },
	])('reconnects after $name', async ({ data }) => {
		const { seqs, cursors } = await run([[commit(1), data], [commit(2)]], 2);

		expect(seqs).toEqual([1, 2]);
		expect(cursors).toEqual([null, '1']);
	});

	it('throws on other errors', async () => {
		await expect(run([[error('InvalidRequest')]], 1)).rejects.toMatchObject({ error: 'InvalidRequest' });
	});

	it('resumes from a timestamp if the server started its sequence over', async () => {
		const { seqs, cursors } = await run([[commit(1_000)], [commit(1)], [commit(2)]], 2);

		expect(seqs).toEqual([1_000, 2]);
		expect(cursors).toEqual([null, '1000', String(stampOf(1_000) - 10_000_000)]);
	});

	it('continues from a new sequence if there are no timestamps', async () => {
		const { seqs, cursors } = await run([[legacy(1_000)], [legacy(1), legacy(2)]], 3);

		expect(seqs).toEqual([1_000, 1, 2]);
		expect(cursors).toEqual([null, '1000']);
	});

	it('lets the caller decide on whether to reconnect', async () => {
		const recover = vi.fn(() => true);
		const { cursors } = await run([[commit(1), error('Whatever')], [commit(2)]], 2, { recover });

		expect(cursors).toEqual([null, '1']);
		expect(recover).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ error: 'Whatever' }),
			expect.objectContaining({ connected: true }),
		);
	});

	it('moves along while there are no events, instead of expiring', async () => {
		vi.useFakeTimers({ now: START });
		const urls: URL[] = [];

		class QuietSocket {
			readyState = 0;
			binaryType = '';
			onopen: ((event: unknown) => void) | null = null;
			onmessage = null;
			onerror = null;
			onclose: ((event: unknown) => void) | null = null;

			constructor(url: string) {
				urls.push(new URL(url));
				setTimeout(() => {
					this.readyState = 1;
					this.onopen?.({});
				}, 1);
			}

			send() {}
			close() {
				this.readyState = 3;
				this.onclose?.({ code: 1000, reason: '' });
			}
		}

		await using stream = subscribeEvents({
			service: 'ws://test',
			collections: ['com.example.rare'],
			WebSocket: QuietSocket,
		});

		void stream.next();
		await vi.advanceTimersByTimeAsync(48 * 3_600_000);

		const lag = Date.now() - stream.cursor! / 1_000;
		expect(lag).toBeLessThanOrEqual(3_600_000);
		expect(Date.now() - Number(urls.at(-1)!.searchParams.get('cursor')) / 1_000).toBeLessThan(2 * 3_600_000);
	});
});

/** refuses every connection, giving the same answer to plain requests */
const startRejecting = async (status: number, body: string) => {
	const server = createServer((_request, response) => response.writeHead(status).end(body));
	server.on('upgrade', (_request, socket) => {
		socket.end(`HTTP/1.1 ${status} Nope\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
	});

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');

	const address = server.address();
	if (typeof address !== 'object' || address === null) {
		throw new Error(`unexpected address`);
	}

	return {
		url: `ws://127.0.0.1:${address.port}`,
		async [Symbol.asyncDispose]() {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
};

describe('rejected connections', () => {
	const tooOld = JSON.stringify({ error: 'CursorTooOld', message: 'cursor 1 below lookback floor' });

	it.each([
		{ name: 'the error from the server', status: 400, body: tooOld, thrown: { error: 'CursorTooOld' } },
		{ name: 'filters that are too long', status: 414, body: '<html>', thrown: { error: 'InvalidRequest' } },
	])('throw $name', async ({ status, body, thrown }) => {
		await using server = await startRejecting(status, body);
		const onInterrupt = vi.fn();
		const stream = subscribeEvents({ service: server.url, cursor: 1, onInterrupt });

		await expect(stream.next()).rejects.toMatchObject({ name: 'SubscriptionError', ...thrown });
		expect(onInterrupt).not.toHaveBeenCalled();
	});

	it('report why to every callback', async () => {
		await using server = await startRejecting(400, tooOld);
		const onInterrupt = vi.fn();
		const recover = vi.fn((_err: unknown, { attempt }: { attempt: number }) => attempt < 1);
		const stream = subscribeEvents({
			service: server.url,
			cursor: 1,
			backoff: FAST_BACKOFF,
			recover,
			onInterrupt,
		});

		await expect(stream.next()).rejects.toMatchObject({ error: 'CursorTooOld' });
		expect(recover.mock.calls[0]![0]).toMatchObject({ error: 'CursorTooOld' });
		expect(onInterrupt.mock.calls[0]![0]).toMatchObject({ error: 'CursorTooOld' });
	});

	it.each([
		{ name: 'the server is unavailable', status: 503, body: tooOld },
		{ name: 'the request would have been fine', status: 426, body: 'upgrade required' },
		{ name: 'the answer is not from the service', status: 400, body: '<html>' },
	])('are retried if $name', async ({ status, body }) => {
		await using server = await startRejecting(status, body);
		const recover = vi.fn((_err: unknown, { attempt }: { attempt: number }) => {
			return attempt >= 2 ? false : undefined;
		});

		const stream = subscribeEvents({ service: server.url, cursor: 1, backoff: FAST_BACKOFF, recover });
		await expect(stream.next()).rejects.toMatchObject({ name: 'ConnectionError' });
		expect(recover).toHaveBeenCalledTimes(3);
	});
});

describe('multiple services', () => {
	const UNREACHABLE = 'ws://127.0.0.1:1';

	it('switches when one cannot be reached, allowing for clock differences', async () => {
		await using server = await startServer();
		await using stream = subscribeEvents({
			service: [UNREACHABLE, server.url],
			cursor: stampOf(60),
			backoff: FAST_BACKOFF,
		});

		const first = stream.next();
		const { socket, url } = await server.accept();
		expect(url.searchParams.get('cursor')).toBe(String(stampOf(50)));

		// repeated from before the cursor
		socket.send(commit(55));
		await expect(first).resolves.toMatchObject({ value: { seq: 55 } });
		void stream.next();
		await vi.waitFor(() => expect(stream.cursor).toBe(stampOf(55)));
	});

	it('resumes from a timestamp on the next service', async () => {
		await using other = await startServer();
		await using server = await startServer();
		await using stream = subscribeEvents({ service: [server.url, other.url], backoff: FAST_BACKOFF });

		const first = stream.next();
		const { socket } = await server.accept();
		socket.send(commit(900));
		await first;

		void stream.next();
		await server[Symbol.asyncDispose]();

		const { url } = await other.accept();
		expect(url.searchParams.get('cursor')).toBe(String(stampOf(890)));
	});

	it('is not affected by a recovery that was still being decided during an update', async () => {
		await using server = await startServer();
		const decision = Promise.withResolvers<boolean>();
		const recover = vi.fn((_err: unknown, _info: { url: string | undefined }) => decision.promise);
		await using stream = subscribeEvents({
			service: [UNREACHABLE, server.url],
			cursor: stampOf(60),
			backoff: FAST_BACKOFF,
			recover,
		});

		void stream.next();
		await vi.waitUntil(() => recover.mock.calls.length > 0);
		stream.update({ dids: [ALICE] });
		decision.resolve(true);

		// the second attempt is still for the first service
		await vi.waitUntil(() => recover.mock.calls.length > 1);
		expect(recover.mock.calls[1]![1].url).toMatch(UNREACHABLE);
	});

	it('stays when all it has is a sequence', async () => {
		const onInterrupt = vi.fn();
		const stream = subscribeEvents({
			service: [UNREACHABLE, 'ws://127.0.0.1:2'],
			cursor: 5,
			backoff: FAST_BACKOFF,
			onInterrupt,
			recover: (_err, { attempt }) => (attempt >= 2 ? false : undefined),
		});

		await expect(stream.next()).rejects.toMatchObject({ name: 'ConnectionError' });
		for (const [, { url }] of onInterrupt.mock.calls) {
			expect(url).toMatch(UNREACHABLE);
		}
	});
});

describe('stopping', () => {
	it('finishes a pending read when closed', async () => {
		await using server = await startServer();
		const stream = subscribeEvents({ service: server.url });

		const first = stream.next();
		const { closed } = await server.accept();
		await stream.close();

		await expect(first).resolves.toEqual({ done: true, value: undefined });
		await closed;
	});

	it('disconnects when a callback throws', async () => {
		await using server = await startServer();
		const stream = subscribeEvents({
			service: server.url,
			onInfo: () => {
				throw new Error(`stop`);
			},
		});

		const first = stream.next();
		const { socket, closed } = await server.accept();
		socket.send(info('OutdatedCursor'));

		await expect(first).rejects.toThrow('stop');
		await closed;
	});

	it('rejects with the abort reason', async () => {
		await using server = await startServer();
		const controller = new AbortController();
		const reason = new Error(`stop`);

		const first = subscribeEvents({ service: server.url, signal: controller.signal }).next();
		const { closed } = await server.accept();
		controller.abort(reason);

		await expect(first).rejects.toBe(reason);
		await closed;
	});
});

it('derives events from the filters', () => {
	type EventOf<T> = T extends EventSubscription<infer TEvent> ? TEvent : never;
	type RecordOf<T, TCollection> =
		Extract<T, { collection: TCollection; record: unknown }> extends {
			record: infer R;
		}
			? R
			: never;

	const service = 'ws://test';

	const all = subscribeEvents({ service });
	expectTypeOf<EventOf<typeof all>>().toEqualTypeOf<JetstreamEvent>();

	const kinds = subscribeEvents({ service, kinds: ['commit', 'identity'] });
	expectTypeOf<EventOf<typeof kinds>>().toEqualTypeOf<CommitEvent | IdentityEvent>();

	const typed = subscribeEvents({ service, collections: [post, { mainSchema: like }], kinds: ['commit'] });
	type Typed = EventOf<typeof typed>;
	expectTypeOf<Typed['collection']>().toEqualTypeOf<'com.example.like' | 'com.example.post'>();
	expectTypeOf<RecordOf<Typed, 'com.example.post'>['text']>().toEqualTypeOf<string>();
	expectTypeOf<RecordOf<Typed, 'com.example.like'>['subject']>().toEqualTypeOf<string>();

	const mixed = subscribeEvents({ service, collections: [post, 'com.other.*'], kinds: ['commit'] });
	type Mixed = EventOf<typeof mixed>;
	expectTypeOf<Mixed['collection']>().toEqualTypeOf<'com.example.post' | `com.other.${string}`>();
	expectTypeOf<RecordOf<Mixed, 'com.example.post'>['text']>().toEqualTypeOf<string>();

	const dynamic = subscribeEvents({
		service,
		collections: [post.object.shape.$type.expected.slice()],
		kinds: ['commit'],
	});
	expectTypeOf<EventOf<typeof dynamic>>().toEqualTypeOf<CommitEvent>();

	// @ts-expect-error
	expect(() => subscribeEvents({ service, kinds: ['commits'], collections: ['com.example.post'] })).toThrow();
});
