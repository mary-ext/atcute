import { getEventListeners } from 'node:events';

import { type Connection, FAST_BACKOFF, type TestServer, startServer } from '@atcute/internal-test-ws';
import { literal, object, record, string, tidString } from '@atcute/lexicons/validations';

import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { identityMessage, post } from './_test-util/messages.ts';
import type { EventFor } from './collections.ts';
import type { ConsumeOptions } from './consumer.ts';
import type { IdentityEvent, TapEvent } from './events.ts';
import { TapClient, type TapClientOptions } from './tap-client.ts';

const ALICE = 'did:web:alice.test';

const like = record(tidString(), object({ $type: literal('com.example.like'), subject: string() }));

const identity = (id: number) => JSON.stringify(identityMessage(id));

const deletion = (id: number, { rkey = `${id}`, did = ALICE } = {}): string => {
	const change = { did, rev: '3l3qo2vutsw2b', collection: 'com.example.post', rkey, live: false };
	return JSON.stringify({ id, type: 'record', record: { ...change, action: 'delete' } });
};

const httpUrl = (server: TestServer) => server.url.replace('ws:', 'http:');

const clientFor = (server: TestServer, options?: Partial<TapClientOptions>) => {
	return new TapClient({ service: httpUrl(server), ...options });
};

const send = ({ socket }: Connection, ...messages: string[]) => {
	for (const message of messages) {
		socket.send(message);
	}
};

const receiveAck = async (connection: Connection): Promise<number> => {
	const { id, type } = JSON.parse(await connection.receive());
	expect(type).toBe('ack');
	return id;
};

const receiveAcks = async (connection: Connection, count: number): Promise<number[]> => {
	const ids: number[] = [];
	while (ids.length < count) {
		ids.push(await receiveAck(connection));
	}
	return ids;
};

/** starts a consumer whose handlers wait until they're told to finish */
const setup = async (options?: Partial<ConsumeOptions>) => {
	const server = await startServer();
	const started: number[] = [];
	const running = new Map<number, PromiseWithResolvers<void>>();

	const consumer = clientFor(server).consume({
		backoff: FAST_BACKOFF,
		handle: (event) => {
			started.push(event.id);

			const result = Promise.withResolvers<void>();
			running.set(event.id, result);
			return result.promise;
		},
		...options,
	});

	return {
		consumer,
		server,
		started,
		connection: await server.accept(),
		finish: (id: number) => running.get(id)!.resolve(),
		fail: (id: number, error: unknown) => running.get(id)!.reject(error),
		until: (...ids: number[]) => vi.waitFor(() => expect(started).toEqual(ids), { interval: 1 }),
		async [Symbol.asyncDispose]() {
			for (const { resolve } of running.values()) {
				resolve();
			}

			// oxlint-disable-next-line typescript/no-empty-function -- checked by the tests that expect it to fail
			consumer.done.catch(() => {});
			await consumer.close();
			await server[Symbol.asyncDispose]();
		},
	};
};

describe('handling events', () => {
	it('acknowledges events once they are handled', async () => {
		await using t = await setup();
		send(t.connection, deletion(1), deletion(2));
		await t.until(1, 2);

		t.finish(2);
		await expect(receiveAck(t.connection)).resolves.toBe(2);
		t.finish(1);
		await expect(receiveAck(t.connection)).resolves.toBe(1);
	});

	it('reads binary messages', async () => {
		await using t = await setup();
		t.connection.socket.send(Buffer.from(deletion(1)));
		await t.until(1);
	});

	it('handles up to `concurrency` events, one at a time if they conflict', async () => {
		await using t = await setup({ concurrency: 2 });
		send(t.connection, deletion(1, { rkey: 'a' }), deletion(2, { rkey: 'a' }));
		send(t.connection, deletion(3, { did: 'did:web:bob.test' }), deletion(4, { did: 'did:web:bob.test' }));
		await t.until(1, 3);

		t.finish(3);
		await t.until(1, 3, 4);
		t.finish(1);
		await t.until(1, 3, 4, 2);
	});

	it('ignores events that are sent again while handling them', async () => {
		await using t = await setup();
		send(t.connection, deletion(1), deletion(1), deletion(2));
		await t.until(1, 2);
		t.finish(1);
		await receiveAck(t.connection);

		// sent before the acknowledgement arrived
		send(t.connection, deletion(1), deletion(3));
		await t.until(1, 2, 3);
		await expect(receiveAck(t.connection)).resolves.toBe(1);
	});

	it('lets other tasks run in between synchronous handlers', async () => {
		await using server = await startServer();
		let handled = 0;
		let handledBefore: number | undefined;

		await using _consumer = clientFor(server).consume({
			handle() {
				if (handled++ === 0) {
					setTimeout(() => (handledBefore = handled), 0);
				}

				const start = performance.now();
				while (performance.now() - start < 1) {
					// like writing to SQLite
				}
			},
		});

		const connection = await server.accept();
		send(connection, ...Array.from({ length: 200 }, (_, index) => deletion(index + 1)));
		await receiveAcks(connection, 200);

		expect(handledBefore).toBeLessThan(150);
	});

	it.each([
		['handled', undefined],
		['skipped', ['com.example.like']],
	])('pauses the socket while too many events are waiting to be %s', async (_name, collections) => {
		using pause = vi.spyOn(WebSocket.prototype, 'pause');
		const { promise, resolve } = Promise.withResolvers<void>();
		const total = 1_600;

		await using server = await startServer();
		await using _consumer = clientFor(server).consume({
			WebSocket,
			collections,
			handle: () => promise,
			onSkip: () => promise,
		});

		const connection = await server.accept();
		const padding = 'x'.repeat(20_000);
		for (let id = 1; id <= total; id++) {
			connection.socket.send(JSON.stringify({ ...JSON.parse(deletion(id)), padding }));
		}

		await vi.waitUntil(() => pause.mock.calls.length > 0, { interval: 1 });
		resolve();
		await expect(receiveAcks(connection, total)).resolves.toHaveLength(total);
	});
});

describe('failed events', () => {
	it('are attempted again until they succeed', async () => {
		await using server = await startServer();
		const problem = new Error(`database is locked`);
		const handle = vi.fn().mockRejectedValueOnce(problem).mockRejectedValueOnce(problem);
		const onError = vi.fn();
		await using _consumer = clientFor(server).consume({ backoff: FAST_BACKOFF, handle, onError });

		const connection = await server.accept();
		send(connection, deletion(1));

		await expect(receiveAck(connection)).resolves.toBe(1);
		expect(handle).toHaveBeenCalledTimes(3);
		expect(onError.mock.calls).toEqual([
			[problem, { event: expect.objectContaining({ id: 1 }), attempt: 0 }],
			[problem, { event: expect.objectContaining({ id: 1 }), attempt: 1 }],
		]);
	});

	it('do not hold up unrelated ones', async () => {
		await using t = await setup({ backoff: { min: 60_000, max: 60_000 }, concurrency: 1 });
		send(t.connection, deletion(1, { rkey: 'a' }), deletion(2), deletion(3, { rkey: 'a' }));
		await t.until(1);

		t.fail(1, new Error(`nope`));
		await t.until(1, 2);
		t.finish(2);
		await expect(receiveAck(t.connection)).resolves.toBe(2);
		expect(t.started).toEqual([1, 2]);
	});

	it('are acknowledged when told to skip', async () => {
		await using t = await setup({ onError: () => 'skip' });
		send(t.connection, deletion(1));
		await t.until(1);

		t.fail(1, new Error(`nope`));
		await expect(receiveAck(t.connection)).resolves.toBe(1);
	});

	it('stop the consumer if the callback throws', async () => {
		const problem = new Error(`giving up`);
		await using t = await setup({
			onError: () => {
				throw problem;
			},
		});
		send(t.connection, deletion(1));
		await t.until(1);

		const done = expect(t.consumer.done).rejects.toBe(problem);
		t.fail(1, new Error(`nope`));
		await done;
		await t.connection.closed;
	});
});

describe('failing after an abort', () => {
	const reason = new Error(`stop`);
	const backoff = { min: 1_000_000, max: 1_000_000 };

	it('is not reported', async () => {
		const controller = new AbortController();
		const onError = vi.fn();
		await using t = await setup({ backoff, onError, signal: controller.signal });
		send(t.connection, deletion(1));
		await t.until(1);

		controller.abort(reason);
		await expect(t.consumer.done).rejects.toBe(reason);
		t.fail(1, reason);
		await new Promise((resolve) => setImmediate(resolve));
		expect(onError).not.toHaveBeenCalled();
	});

	it('does not keep the process alive for a retry', async () => {
		using setTimeout = vi.spyOn(globalThis, 'setTimeout');
		const controller = new AbortController();
		const onError = vi.fn(() => controller.abort(reason));
		await using t = await setup({ backoff, onError, signal: controller.signal });
		send(t.connection, deletion(1));
		await t.until(1);

		t.fail(1, new Error(`nope`));
		await expect(t.consumer.done).rejects.toBe(reason);
		await new Promise((resolve) => setImmediate(resolve));
		expect(onError).toHaveBeenCalledTimes(1);
		expect(setTimeout.mock.calls.filter(([, delay]) => delay! >= backoff.min / 2)).toEqual([]);
	});
});

describe('skipped events', () => {
	it('are acknowledged after they were reported', async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const onSkip = vi.fn(() => promise);
		await using t = await setup({ collections: ['com.example.like'], onSkip });
		send(t.connection, 'not json', deletion(1), identity(2));

		await t.until(2);
		t.finish(2);
		await expect(receiveAck(t.connection)).resolves.toBe(2);
		expect(onSkip.mock.calls).toEqual([
			[expect.objectContaining({ reason: 'invalid-message' })],
			[expect.objectContaining({ reason: 'unlisted-collection' })],
		]);

		resolve();
		await expect(receiveAck(t.connection)).resolves.toBe(1);
	});

	it('stop the consumer without being acknowledged if the callback throws', async () => {
		const problem = new Error(`unexpected`);
		await using t = await setup({
			onSkip: () => {
				throw problem;
			},
		});

		const received = vi.fn();
		t.connection.socket.on('message', received);
		send(t.connection, '{"id":1}');

		await expect(t.consumer.done).rejects.toBe(problem);
		await t.connection.closed;
		expect(received).not.toHaveBeenCalled();
	});
});

const setupBatches = async (handle: (events: TapEvent[]) => unknown, onError?: () => void) => {
	const server = await startServer();
	const consumer = clientFor(server).consumeBatches({
		backoff: FAST_BACKOFF,
		maxSize: 3,
		handle,
		onError,
	});

	return {
		connection: await server.accept(),
		async [Symbol.asyncDispose]() {
			await consumer.close();
			await server[Symbol.asyncDispose]();
		},
	};
};

describe('batches', () => {
	it('contain what was received in the meantime', async () => {
		const first = Promise.withResolvers<void>();
		const batches: number[][] = [];
		await using t = await setupBatches((events) => {
			return batches.push(events.map((event) => event.id)) === 1 ? first.promise : undefined;
		});

		send(t.connection, deletion(1));
		await vi.waitFor(() => expect(batches).toEqual([[1]]), { interval: 1 });
		send(t.connection, ...[2, 3, 4, 5].map((id) => deletion(id)), 'not json', '{"id":6}');
		await expect(receiveAck(t.connection)).resolves.toBe(6);

		first.resolve();
		await expect(receiveAcks(t.connection, 5)).resolves.toEqual([1, 2, 3, 4, 5]);
		expect(batches).toEqual([[1], [2, 3, 4], [5]]);
	});

	it('are split up when they fail, so that only the culprit is attempted again', async () => {
		const first = Promise.withResolvers<void>();
		const problem = new Error(`nope`);
		const batches: number[][] = [];
		const onError = vi.fn();

		await using t = await setupBatches(async (events) => {
			batches.push(events.map((event) => event.id));

			if (batches.length === 1) {
				await first.promise;
			} else if (events.some((event) => event.id === 3) && onError.mock.calls.length === 0) {
				throw problem;
			}
		}, onError);

		send(t.connection, deletion(1), deletion(2), deletion(3), deletion(4), '{"id":5}');
		await expect(receiveAck(t.connection)).resolves.toBe(5);
		first.resolve();

		const acks = await receiveAcks(t.connection, 4);
		expect(acks.toSorted((a, b) => a - b)).toEqual([1, 2, 3, 4]);
		expect(batches.slice(0, 5)).toEqual([[1], [2, 3, 4], [2], [3], [4]]);
		expect(batches[5]).toEqual([3]);
		expect(onError).toHaveBeenCalledExactlyOnceWith(problem, {
			event: expect.objectContaining({ id: 3 }),
			attempt: 0,
		});
	});
});

describe('reconnecting', () => {
	it('holds back acknowledgements while disconnected', async () => {
		const onInterrupt = vi.fn();
		await using t = await setup({ onInterrupt });
		send(t.connection, deletion(1), deletion(2));
		await t.until(1, 2);

		t.connection.socket.close(1000);
		await vi.waitUntil(() => onInterrupt.mock.calls.length > 0, { interval: 1 });
		t.finish(1);

		const connection = await t.server.accept();
		await expect(receiveAck(connection)).resolves.toBe(1);

		send(connection, deletion(2), deletion(3));
		await t.until(1, 2, 3);
	});

	it('accepts IDs that were reused after a restart', async () => {
		await using t = await setup();
		send(t.connection, deletion(5, { rkey: 'a' }));
		await t.until(5);
		t.finish(5);
		await receiveAck(t.connection);
		t.connection.socket.close();

		send(await t.server.accept(), deletion(1, { rkey: 'a' }));
		await t.until(5, 1);
	});

	it.each([
		[401, 'atproto admin auth required, but missing or incorrect password'],
		[400, 'websocket not available in webhook mode'],
	])('stops if Tap rejects the connection with %i', async (status, message) => {
		const fetch = vi.fn(async () => Response.json({ message }, { status }));
		await using server = await startServer({ verifyClient: (_info, reject) => reject(false, status) });

		const client = clientFor(server, { adminPassword: 'hunter2', fetch });
		const consumer = client.consume({ backoff: FAST_BACKOFF, handle: () => {} });

		await expect(consumer.done).rejects.toMatchObject({ name: 'TapError', status, message });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			`${httpUrl(server)}/channel`,
			expect.objectContaining({ headers: { authorization: 'Basic YWRtaW46aHVudGVyMg==' } }),
		);
	});

	it('keeps trying if it fails for another reason', async () => {
		let attempts = 0;
		await using server = await startServer({
			verifyClient: (_info, respond) => respond(++attempts > 2, 503),
		});

		const fetch = vi.fn(async () => new Response('Bad Request', { status: 400 }));
		const onOpen = vi.fn();
		await using _consumer = clientFor(server, { fetch }).consume({
			backoff: FAST_BACKOFF,
			handle: () => {},
			onOpen,
		});

		await server.accept();
		await vi.waitUntil(() => onOpen.mock.calls.length > 0, { interval: 1 });
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('uses the password and path of the server', async () => {
		await using server = await startServer();
		const service = `${httpUrl(server)}/tap`;
		const client = new TapClient({ service, adminPassword: 'hunter2' });
		await using _consumer = client.consume({ handle: () => {} });

		const { headers, url } = await server.accept();
		expect(url.pathname).toBe('/tap/channel');
		expect(headers.authorization).toBe('Basic YWRtaW46aHVudGVyMg==');
	});
});

describe('stopping', () => {
	it('waits for handlers when closed, without starting any more', async () => {
		await using t = await setup({ concurrency: 1 });
		send(t.connection, deletion(1), deletion(2));
		await t.until(1);

		const closed = t.consumer.close();
		send(t.connection, deletion(3));
		t.finish(1);

		await expect(receiveAck(t.connection)).resolves.toBe(1);
		await Promise.all([closed, t.consumer.done, t.connection.closed]);
		expect(t.started).toEqual([1]);
	});

	it('does not wait for events that are attempted again later', async () => {
		const onError = vi.fn();
		await using t = await setup({ backoff: { min: 60_000, max: 60_000 }, onError });
		send(t.connection, deletion(1));
		await t.until(1);
		t.fail(1, new Error(`nope`));
		await vi.waitUntil(() => onError.mock.calls.length > 0, { interval: 1 });

		await t.consumer.close();
		await expect(t.consumer.done).resolves.toBe(undefined);
	});

	it('can be closed while reconnecting', async () => {
		const onInterrupt = vi.fn();
		await using t = await setup({ backoff: { min: 60_000, max: 60_000 }, onInterrupt });
		t.connection.socket.close();
		await vi.waitUntil(() => onInterrupt.mock.calls.length > 0, { interval: 1 });

		await t.consumer.close();
		await t.consumer.done;
	});

	it('stops right away when aborted, even while closing', async () => {
		const controller = new AbortController();
		const reason = new Error(`stop`);
		await using t = await setup({ signal: controller.signal });
		send(t.connection, deletion(1));
		await t.until(1);

		const closed = t.consumer.close();
		controller.abort(reason);

		await expect(t.consumer.done).rejects.toBe(reason);
		await Promise.all([closed, t.connection.closed]);
		expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
	});

	it('does not connect if already aborted', async () => {
		const reason = new Error(`stop`);
		const client = new TapClient({ service: 'http://127.0.0.1:1' });
		const consumer = client.consume({ handle: () => {}, signal: AbortSignal.abort(reason) });

		await expect(consumer.done).rejects.toBe(reason);
	});
});

it('rejects invalid limits', () => {
	const client = new TapClient({ service: 'http://127.0.0.1:1' });

	expect(() => client.consume({ concurrency: 0, handle: () => {} })).toThrow(RangeError);
	expect(() => client.consumeBatches({ maxSize: 1.5, handle: () => {} })).toThrow(RangeError);
	expect(() => client.consume({ collections: [], handle: () => {} })).toThrow(RangeError);
});

/** only checked by the compiler */
const typecheck = (_callback: (client: TapClient) => unknown) => {};
const ingestAny = (_event: TapEvent) => {};

it('infers events from the collections', () => {
	typecheck((client) => {
		return client.consume({
			collections: [post, { mainSchema: like }, 'com.example.other', 'com.other.*'],
			handle(event) {
				if (event.kind === 'identity') {
					expectTypeOf(event).toEqualTypeOf<IdentityEvent>();
				} else if (event.operation === 'delete') {
					expectTypeOf(event).not.toHaveProperty('record');
				} else if (event.collection === 'com.example.post') {
					expectTypeOf(event.record.text).toEqualTypeOf<string>();
				} else if (event.collection === 'com.example.like') {
					expectTypeOf(event.record.subject).toEqualTypeOf<string>();
				} else {
					expectTypeOf(event.record).toEqualTypeOf<Record<string, unknown>>();
				}
			},
			onError(_error, { event }) {
				return event.kind === 'record' && event.collection === 'com.example.post' ? 'skip' : undefined;
			},
		});
	});

	const collections = [post, like] as const;
	const ingest = async (_event: EventFor<(typeof collections)[number]>) => {};

	typecheck((client) => client.consume({ collections, handle: ingest }));
	typecheck((client) => client.consume({ collections, handle: ingestAny }));
	typecheck((client) =>
		client.consumeBatches({ collections, maxSize: 10, handle: (events) => events.map(ingest) }),
	);
});
