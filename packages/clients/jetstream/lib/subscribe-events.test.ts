import { FirehoseError } from '@atcute/firehose';

import { describe, expect, it, vi } from 'vitest';

// captured from jetstream.us-east.bsky.network
import capturedFrames from './_test-util/captured-frames.json' with { type: 'json' };
import { FAST_RECONNECT, type TestServer, startServer as startWsServer } from './_test-util/ws-server.ts';
import type { CursorStore } from './cursor.ts';
import {
	type SubscribeEventsMessage,
	type SubscribeEventsOptions,
	subscribeEvents,
} from './subscribe-events.ts';

const startServer = () => startWsServer({ handleProtocols: () => 'xrpc.v1.json' });

const messageFrame = (payload: Record<string, unknown>): string => {
	return JSON.stringify({ $type: 'message', payload });
};

const commitFrame = (seq: number): string => {
	return messageFrame({
		$type: 'network.bsky.jetstream.subscribeEvents#commit',
		seq,
		did: 'did:plc:eygmaihciaxprqvxpfvl6flk',
		time: '2024-09-09T19:46:02.329308Z',
		rev: '3l3qo2vutsw2b',
		operation: 'create',
		collection: 'app.bsky.feed.like',
		rkey: '3l3qo2vuowo2b',
		cid: 'bafyreidwaivazkwu67xztlmuobx35hs2lnfh3kolmgfmucldvhd3sgzcqi',
		record: { $type: 'app.bsky.feed.like', createdAt: '2024-09-09T19:46:02.102Z' },
	});
};

const infoFrame = messageFrame({
	$type: 'network.bsky.jetstream.subscribeEvents#info',
	name: 'OutdatedCursor',
});
const unknownFrame = messageFrame({ $type: 'network.bsky.jetstream.subscribeEvents#future', seq: 99 });
const errorFrame = JSON.stringify({ $type: 'error', error: 'ConsumerTooSlow', message: 'go away' });

/** answers each connection with the frames scripted for it, hanging up on all but the last */
const play = async (server: TestServer, script: string[][]): Promise<(string | null)[]> => {
	const cursors: (string | null)[] = [];

	for (const [index, frames] of script.entries()) {
		const { socket, url } = await server.accept();
		cursors.push(url.searchParams.get('cursor'));

		for (const frame of frames) {
			socket.send(frame);
		}

		if (index < script.length - 1) {
			socket.close();
		}
	}

	return cursors;
};

const take = async (stream: AsyncIterable<SubscribeEventsMessage>, count: number): Promise<number[]> => {
	const seqs: number[] = [];

	for await (const message of stream) {
		if (seqs.push(message.seq) === count) {
			break;
		}
	}

	return seqs;
};

/** takes `count` events off a scripted server; gives their sequences, and the cursor of each connection */
const run = async (script: string[][], count: number, options?: Partial<SubscribeEventsOptions>) => {
	await using server = await startServer();
	const stream = subscribeEvents({ service: server.url, ws: FAST_RECONNECT, ...options });

	const [seqs, cursors] = await Promise.all([take(stream, count), play(server, script)]);
	return { seqs, cursors };
};

const createStore = (initialSeq?: number) => {
	let stored = initialSeq;

	return {
		load: vi.fn(() => stored),
		save: vi.fn((seq: number) => void (stored = seq)),
	} satisfies CursorStore;
};

const savesOf = (store: ReturnType<typeof createStore>) => store.save.mock.calls.map(([seq]) => seq);

describe('delivery', () => {
	it.each(Object.entries(capturedFrames))('delivers a captured %s frame', async (_name, frame) => {
		await using server = await startServer();
		const onError = vi.fn();
		const stream = subscribeEvents({ service: server.url, onError });

		const next = stream.next();
		const { socket } = await server.accept();
		socket.send(JSON.stringify(frame));
		// ends the test early if the frame is dropped
		socket.send(commitFrame(Number.MAX_SAFE_INTEGER));

		await expect(next).resolves.toEqual({ done: false, value: frame.payload });
		expect(onError).not.toHaveBeenCalled();

		await stream.return();
	});

	it('drops events redelivered by inclusive replay', async () => {
		const { seqs } = await run([[1, 2, 2, 1, 3].map(commitFrame)], 3);

		expect(seqs).toEqual([1, 2, 3]);
	});

	it('rejects when the sequence starts over, instead of dropping every event', async () => {
		await expect(run([[commitFrame(1_000)], [commitFrame(1), commitFrame(2)]], 3)).rejects.toThrow(
			'sequence was reset',
		);
	});

	it('routes info advisories to onInfo', async () => {
		const onInfo = vi.fn();
		const { seqs } = await run([[infoFrame, commitFrame(4)]], 1, { onInfo });

		expect(seqs).toEqual([4]);
		expect(onInfo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'OutdatedCursor' }));
	});

	it('reports error frames and keeps streaming', async () => {
		const onError = vi.fn();
		const { seqs } = await run([[errorFrame], [commitFrame(1)]], 1, { onError });

		expect(seqs).toEqual([1]);
		expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(FirehoseError));
		expect(onError.mock.calls[0]![0]).toMatchObject({ error: 'ConsumerTooSlow' });
	});
});

describe('cursor', () => {
	it.each([
		{
			name: 'omits it until an event arrives, then resumes from it',
			script: [[], [commitFrame(7)], [commitFrame(8)]],
			cursors: [null, null, '7'],
			seqs: [7, 8],
		},
		{
			name: 'starts from the given sequence',
			cursor: 5,
			script: [[commitFrame(9)], [commitFrame(10)]],
			cursors: ['5', '9'],
			seqs: [9, 10],
		},
		{
			name: 'starts from a v1 timestamp, then resumes from a sequence',
			cursor: 1_725_911_162_329_308,
			script: [
				[commitFrame(1), commitFrame(2)],
				[commitFrame(2), commitFrame(3)],
			],
			cursors: ['1725911162329308', '2'],
			seqs: [1, 2, 3],
		},
		{
			name: 'is not moved by frames from a newer lexicon',
			script: [[unknownFrame], [commitFrame(2)]],
			cursors: [null, null],
			seqs: [2],
		},
	])('$name', async ({ cursor, script, cursors, seqs }) => {
		await expect(run(script, seqs.length, { cursor })).resolves.toEqual({ seqs, cursors });
	});

	it.each([
		{ name: 'an empty store', initial: undefined, cursor: null },
		{ name: 'a sequence', initial: 19, cursor: '19' },
		{ name: 'a timestamp', initial: 1.7e15, cursor: '1700000000000000' },
	])('does not redeliver the event being handled when resuming from $name', async ({ initial, cursor }) => {
		await using server = await startServer();
		const stream = subscribeEvents({
			service: server.url,
			cursor: createStore(initial),
			ws: FAST_RECONNECT,
		});

		const first = stream.next();
		const before = await server.accept();
		before.socket.send(commitFrame(20));
		await expect(first).resolves.toMatchObject({ value: { seq: 20 } });

		// 20 isn't saved until the next event is asked for
		before.socket.close();
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe(cursor);

		after.socket.send(commitFrame(20));
		after.socket.send(commitFrame(21));
		await expect(stream.next()).resolves.toMatchObject({ value: { seq: 21 } });

		await stream.return();
	});

	it('does not redeliver the event being handled after earlier ones were saved', async () => {
		await using server = await startServer();
		const store = createStore(19);
		const stream = subscribeEvents({ service: server.url, cursor: store, ws: FAST_RECONNECT });

		const first = stream.next();
		const before = await server.accept();
		before.socket.send(commitFrame(20));
		before.socket.send(commitFrame(21));
		await first;
		await expect(stream.next()).resolves.toMatchObject({ value: { seq: 21 } });
		expect(savesOf(store)).toEqual([20]);

		before.socket.close();
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe('20');
		for (const seq of [20, 21, 22]) {
			after.socket.send(commitFrame(seq));
		}
		await expect(stream.next()).resolves.toMatchObject({ value: { seq: 22 } });

		await stream.return();
	});

	it.each([
		{ name: 'ahead', stored: 150, next: 200 },
		{ name: 'back', stored: 5, next: 6 },
	])('can be moved $name through the store', async ({ stored, next }) => {
		await using server = await startServer();
		const store = createStore(19);
		const stream = subscribeEvents({ service: server.url, cursor: store, ws: FAST_RECONNECT });

		const first = stream.next();
		const before = await server.accept();
		expect(before.url.searchParams.get('cursor')).toBe('19');
		before.socket.send(commitFrame(20));
		await expect(first).resolves.toMatchObject({ value: { seq: 20 } });

		store.load.mockReturnValue(stored);
		before.socket.close();

		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe(String(stored));
		after.socket.send(commitFrame(next));
		await expect(stream.next()).resolves.toMatchObject({ value: { seq: next } });

		await stream.return();
	});

	it('is loaded from the store, and flushed to it on exit', async () => {
		const store = createStore(12);
		const { cursors } = await run([[13, 14, 15].map(commitFrame)], 3, {
			cursor: store,
			cursorSaveInterval: 60_000,
		});

		expect(cursors).toEqual(['12']);
		// the consumer broke off while handling 15, so it has to be delivered again
		expect(savesOf(store)).toEqual([13, 14]);
	});

	it('is saved after every event when the interval is zero', async () => {
		const store = createStore();
		await run([[1, 2, 3, 4].map(commitFrame)], 4, { cursor: store, cursorSaveInterval: 0 });

		expect(savesOf(store)).toEqual([1, 2, 3]);
	});

	it('is flushed before reconnecting', async () => {
		const store = createStore();
		const { cursors } = await run([[commitFrame(30), commitFrame(31)], [commitFrame(32)]], 3, {
			cursor: store,
			cursorSaveInterval: 60_000,
		});

		expect(cursors).toEqual([null, '31']);
		expect(savesOf(store)).toEqual([30, 31]);
	});

	it.each([
		['saving the cursor', undefined],
		['reporting a store which fails to save', new Error(`storage is full`)],
	])('rejects with the abort reason after %s', async (_name, failure) => {
		await using server = await startServer();

		const controller = new AbortController();
		const reason = new Error(`stop`);
		const store = createStore();
		const onError = vi.fn();

		const stream = subscribeEvents({
			service: server.url,
			cursor: store,
			cursorSaveInterval: 60_000,
			signal: controller.signal,
			onError,
		});

		const first = stream.next();
		const { socket, closed } = await server.accept();
		socket.send(commitFrame(5));
		socket.send(commitFrame(6));

		await first;
		await expect(stream.next()).resolves.toMatchObject({ value: { seq: 6 } });
		expect(savesOf(store)).toEqual([5]);

		if (failure !== undefined) {
			store.save.mockImplementation(() => {
				throw failure;
			});
		}

		controller.abort(reason);
		await expect(stream.next()).rejects.toBe(reason);
		await closed;

		expect(savesOf(store)).toEqual([5, 6]);
		expect(onError.mock.calls).toEqual(failure !== undefined ? [[failure]] : []);
	});
});

describe('filters', () => {
	it('are sent as query parameters', async () => {
		await using server = await startServer();
		const stream = subscribeEvents({
			service: server.url,
			collections: ['app.bsky.feed.like', 'app.bsky.feed.*'],
			dids: ['did:plc:eygmaihciaxprqvxpfvl6flk'],
			kinds: ['commit'],
			maxMessageSizeBytes: 4096,
		});

		const next = stream.next();
		const { socket, url } = await server.accept();
		expect([...url.searchParams]).toEqual([
			['collections', 'app.bsky.feed.like'],
			['collections', 'app.bsky.feed.*'],
			['dids', 'did:plc:eygmaihciaxprqvxpfvl6flk'],
			['kinds', 'commit'],
			['maxMessageSizeBytes', '4096'],
		]);

		socket.send(commitFrame(1));
		await next;
		await stream.return();
	});

	it('are left out by default', async () => {
		await using server = await startServer();
		const stream = subscribeEvents({ service: server.url });

		const next = stream.next();
		const { socket, url } = await server.accept();
		expect(url.search).toBe('');

		socket.send(commitFrame(1));
		await next;
		await stream.return();
	});
});
