import { type Connection, startServer } from '@atcute/internal-test-ws';

import { ValiError } from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { JetstreamSubscription } from './subscription.ts';

/** reconnect without making the test wait */
const FAST_RECONNECT = { minReconnectionDelay: 1, maxReconnectionDelay: 1, minUptime: 1 };

/** how far the cursor goes back when connecting to another instance */
const ROLLBACK = 10_000_000;

const accountEvent = (timeUs: unknown) => ({
	did: 'did:plc:eygmaihciaxprqvxpfvl6flk',
	kind: 'account',
	time_us: timeUs,
	account: {
		did: 'did:plc:eygmaihciaxprqvxpfvl6flk',
		active: true,
		seq: 1,
		time: '2024-09-09T19:46:02.329308Z',
	},
});

const send = ({ socket }: Connection, message: unknown) => socket.send(JSON.stringify(message));
const cursorOf = ({ url }: Connection) => Number(url.searchParams.get('cursor'));

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('connecting', () => {
	it('sends the filters once connected', async () => {
		await using server = await startServer();
		const events = new JetstreamSubscription({
			url: server.url,
			cursor: 1_000,
			wantedCollections: ['app.bsky.feed.like'],
			wantedDids: ['did:plc:eygmaihciaxprqvxpfvl6flk'],
		})[Symbol.asyncIterator]();

		const connection = await server.accept();

		expect(connection.url.pathname + connection.url.search).toBe('/subscribe?requireHello=true&cursor=1000');
		expect(JSON.parse(await connection.receive())).toEqual({
			type: 'options_update',
			payload: {
				wantedCollections: ['app.bsky.feed.like'],
				wantedDids: ['did:plc:eygmaihciaxprqvxpfvl6flk'],
			},
		});

		await events.return?.();
		await connection.closed;
	});

	it('starts from the current time by default', () => {
		vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 });

		expect(new JetstreamSubscription({ url: 'ws://127.0.0.1' }).cursor).toBe(1_700_000_000_000_000);
	});
});

describe('messages', () => {
	it('skips messages it cannot deliver, reporting why', async () => {
		await using server = await startServer();

		const onError = vi.fn();
		const events = new JetstreamSubscription({ url: server.url, cursor: 0, onError })[Symbol.asyncIterator]();

		const connection = await server.accept();
		connection.socket.send('not json');
		send(connection, accountEvent('not a number'));
		send(connection, accountEvent(5));

		await expect(events.next()).resolves.toEqual({ done: false, value: accountEvent(5) });
		expect(onError.mock.calls).toEqual([
			[expect.objectContaining({ message: 'failed to parse jetstream message' })],
			[expect.any(ValiError)],
		]);

		await events.return?.();
	});

	it('delivers any object as is when validation is off', async () => {
		await using server = await startServer();

		const onError = vi.fn();
		const events = new JetstreamSubscription({ url: server.url, validateEvents: false, onError })[
			Symbol.asyncIterator
		]();

		const connection = await server.accept();
		send(connection, null);
		send(connection, 1);
		send(connection, { kind: 'future', time_us: 5 });

		await expect(events.next()).resolves.toEqual({ done: false, value: { kind: 'future', time_us: 5 } });
		expect(onError.mock.calls).toEqual([[expect.any(TypeError)], [expect.any(TypeError)]]);

		await events.return?.();
	});
});

describe('cursor', () => {
	it('resumes from the latest event', async () => {
		await using server = await startServer();
		const jetstream = new JetstreamSubscription({ url: server.url, cursor: 100, ws: FAST_RECONNECT });
		const events = jetstream[Symbol.asyncIterator]();

		const before = await server.accept();
		send(before, accountEvent(200));
		// events aren't strictly ordered
		send(before, accountEvent(150));
		await events.next();
		await events.next();
		expect(jetstream.cursor).toBe(200);

		before.socket.close();
		expect(cursorOf(await server.accept())).toBe(200);

		await events.return?.();
	});

	it('rolls back whenever the instance may have changed', async () => {
		await using first = await startServer();
		await using second = await startServer();

		const start = 50_000_000;
		const random = vi.spyOn(Math, 'random').mockReturnValue(0);
		const events = new JetstreamSubscription({
			url: [first.url, second.url],
			cursor: start,
			ws: FAST_RECONNECT,
		})[Symbol.asyncIterator]();

		// there's no telling which instance the initial cursor came from
		const initial = await first.accept();
		expect(cursorOf(initial)).toBe(start - ROLLBACK);

		send(initial, accountEvent(start + 1));
		await events.next();
		initial.socket.close();

		const same = await first.accept();
		expect(cursorOf(same)).toBe(start + 1);

		random.mockReturnValue(0.9);
		same.socket.close();

		const switched = await second.accept();
		expect(cursorOf(switched)).toBe(start + 1 - ROLLBACK);

		// still replaying what the previous instance had sent, so it has to roll back again
		send(switched, accountEvent(start));
		await events.next();
		switched.socket.close();
		expect(cursorOf(await second.accept())).toBe(start + 1 - ROLLBACK);

		await events.return?.();
	});

	it('does not roll back past zero', async () => {
		await using server = await startServer();
		const events = new JetstreamSubscription({ url: [server.url], cursor: 1 })[Symbol.asyncIterator]();

		expect(cursorOf(await server.accept())).toBe(0);
		await events.return?.();
	});
});

describe('updateOptions()', () => {
	it('updates filters over the existing connection', async () => {
		await using server = await startServer();
		const jetstream = new JetstreamSubscription({ url: server.url, cursor: 100 });
		const events = jetstream[Symbol.asyncIterator]();

		const connection = await server.accept();
		await connection.receive();

		// the cursor hasn't changed, so this doesn't warrant a reconnection
		jetstream.updateOptions({ wantedCollections: ['app.bsky.feed.post'], cursor: 100 });

		expect(JSON.parse(await connection.receive())).toEqual({
			type: 'options_update',
			payload: { wantedCollections: ['app.bsky.feed.post'] },
		});

		await events.return?.();
	});

	it.each([
		['the cursor', { cursor: 500 }, 500],
		['a connection option', { validateEvents: false }, 100],
	])('reconnects when %s changes', async (_name, update, cursor) => {
		await using server = await startServer();
		const jetstream = new JetstreamSubscription({ url: server.url, cursor: 100 });
		const events = jetstream[Symbol.asyncIterator]();

		const before = await server.accept();
		jetstream.updateOptions(update);
		await before.closed;

		const after = await server.accept();
		expect(cursorOf(after)).toBe(cursor);

		send(after, accountEvent(600));
		await expect(events.next()).resolves.toMatchObject({ value: { time_us: 600 } });

		await events.return?.();
	});

	it('applies to the next connection when there is none', async () => {
		await using server = await startServer();
		const jetstream = new JetstreamSubscription({ url: 'ws://unused.invalid', cursor: 100 });

		jetstream.updateOptions({ url: server.url, cursor: 200 });
		expect(jetstream.getOptions()).toEqual({ url: server.url, cursor: 200 });

		const events = jetstream[Symbol.asyncIterator]();
		expect(cursorOf(await server.accept())).toBe(200);
		await events.return?.();
	});
});
