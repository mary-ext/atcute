import { ComAtprotoSyncSubscribeRepos } from '@atcute/atproto';
import { encode } from '@atcute/cbor';
import {
	type XRPCSubprotocol,
	array,
	integer,
	literal,
	object,
	optional,
	string,
	subscription,
	variant,
} from '@atcute/lexicons/validations';
import { concat } from '@atcute/uint8array';
import { ConnectionError } from '@atcute/util-ws';

import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';

import { FAST_BACKOFF, type TestServer, startServer } from './_test-util/ws-server.ts';
import { ProtocolError, SubscriptionError } from './errors.ts';
import { subscribe } from './subscribe.ts';
import type { SubscribeOptions } from './types.ts';

const createEvents = (subprotocol?: XRPCSubprotocol) => {
	return subscription('com.example.subscribeEvents', {
		params: object({ cursor: optional(integer()), kinds: optional(array(string())) }),
		message: variant([
			object({
				$type: optional(literal('com.example.subscribeEvents#event')),
				seq: integer(),
				value: optional(string(), () => 'default'),
			}),
			object({ $type: optional(literal('com.example.subscribeEvents#info')), name: string() }),
		]),
		subprotocol,
	});
};

const events = createEvents();

/** has a cursor that isn't a sequence */
const revisions = subscription('com.example.subscribeRevisions', {
	params: object({ cursor: optional(string()) }),
	message: object({ rev: string() }),
});

/** has a param that's required, and no cursor */
const logs = subscription('com.example.subscribeLogs', {
	params: object({ job: string() }),
	message: object({ line: string() }),
});

const frame = (body: object, t?: string) => concat([encode({ op: 1, t }), encode(body)]);
const event = (seq: unknown) => frame({ seq, value: 'x' }, '#event');
const info = frame({ name: 'OutdatedCursor' }, '#info');
const unknown = frame({ seq: 99 }, '#future');
const error = (name: string) => concat([encode({ op: -1 }), encode({ error: name, message: 'go away' })]);

type Script = (Uint8Array | string)[][];

/** answers each connection with the frames scripted for it, hanging up on all but the last */
const play = async (server: TestServer, script: Script): Promise<(string | null)[]> => {
	const cursors: (string | null)[] = [];

	for (const [index, frames] of script.entries()) {
		const { socket, url } = await server.accept();
		cursors.push(url.searchParams.get('cursor'));

		for (const data of frames) {
			socket.send(data);
		}

		if (index < script.length - 1) {
			socket.close();
		}
	}

	return cursors;
};

/** takes `count` events off a scripted server; gives their sequences, and the cursor of each connection */
const run = async (script: Script, count: number, options?: Partial<SubscribeOptions<typeof events>>) => {
	await using server = await startServer();

	const take = async () => {
		const seqs: number[] = [];

		for await (const message of subscribe(events, {
			service: server.url,
			backoff: FAST_BACKOFF,
			...options,
		})) {
			if ('seq' in message && seqs.push(message.seq) === count) {
				break;
			}
		}

		return seqs;
	};

	const [seqs, cursors] = await Promise.all([take(), play(server, script)]);
	return { seqs, cursors };
};

/** subscribes without a cursor */
const subscribeLogs = (server: TestServer, options?: Partial<SubscribeOptions<typeof logs>>) => {
	return subscribe(logs, { service: server.url, params: { job: 'x' }, backoff: FAST_BACKOFF, ...options });
};

describe('request', () => {
	it('accepts a lexicon module, and an HTTP url', async () => {
		await using server = await startServer();
		const messages = subscribe(ComAtprotoSyncSubscribeRepos, {
			service: server.url.replace('ws:', 'http:'),
		});

		const first = messages.next();
		const { socket, url } = await server.accept();
		expect(url.pathname + url.search).toBe('/xrpc/com.atproto.sync.subscribeRepos');

		socket.send(frame({ name: 'OutdatedCursor' }, '#info'));
		await expect(first).resolves.toEqual({
			done: false,
			value: { $type: 'com.atproto.sync.subscribeRepos#info', name: 'OutdatedCursor' },
		});

		await messages.return();
	});

	it('serializes arrays as repeated keys, leaving out undefined', async () => {
		await using server = await startServer();
		const messages = subscribe(events, {
			service: server.url,
			params: { kinds: ['commit', 'identity'] },
		});

		const first = messages.next();
		const { socket, url } = await server.accept();
		expect(url.search).toBe('?kinds=commit&kinds=identity');

		socket.send(event(1));
		await first;
		await messages.return();
	});

	it('evaluates functions on every connection attempt', async () => {
		await using server = await startServer();

		let count = 0;
		const service = vi.fn(async () => server.url).mockRejectedValueOnce(new Error(`did not resolve`));
		const onInterrupt = vi.fn();

		const messages = subscribe(events, {
			service,
			params: () => ({ kinds: [`${++count}`] }),
			headers: () => ({ authorization: `Bearer ${count}` }),
			backoff: FAST_BACKOFF,
			onInterrupt,
		});

		const first = messages.next();
		const before = await server.accept();
		before.socket.close();
		const after = await server.accept();
		after.socket.send(event(1));
		await first;

		expect(before.url.search).toBe('?kinds=2');
		expect(after.url.search).toBe('?kinds=3');
		expect(after.headers.authorization).toBe('Bearer 3');
		expect(onInterrupt.mock.calls[0]).toMatchObject([
			{ reason: 'failed', cause: { message: 'did not resolve' } },
			{ attempt: 0 },
		]);

		await messages.return();
	});

	it('throws on an invalid url', async () => {
		await expect(subscribe(events, { service: 'nope' }).next()).rejects.toThrow(TypeError);
	});

	it.each([
		{ name: 'the legacy framing by default', offers: undefined, data: event(1) },
		{
			name: 'the subprotocol from the lexicon',
			declared: 'xrpc.v1.json',
			offers: 'xrpc.v1.json',
			data: JSON.stringify({
				$type: 'message',
				payload: { $type: 'com.example.subscribeEvents#event', seq: 1, value: 'x' },
			}),
		},
		{
			name: 'the subprotocol from the options over the one from the lexicon',
			declared: 'xrpc.v1.json',
			configured: 'xrpc.v1.cbor',
			offers: 'xrpc.v1.cbor',
			data: encode({
				$type: 'message',
				payload: { $type: 'com.example.subscribeEvents#event', seq: 1, value: 'x' },
			}),
		},
	])('uses $name', async ({ declared, configured, offers, data }) => {
		await using server = await startServer();
		const messages = subscribe(createEvents(declared), { service: server.url, subprotocol: configured });

		const first = messages.next();
		const { socket, headers } = await server.accept();
		expect(headers['sec-websocket-protocol']).toBe(offers);

		socket.send(data);
		await expect(first).resolves.toEqual({
			done: false,
			value: { $type: 'com.example.subscribeEvents#event', seq: 1, value: 'x' },
		});

		await messages.return();
	});
});

describe('messages', () => {
	it('skips unknown types and frames without moving the cursor', async () => {
		const future = concat([encode({ op: 2 }), encode({})]);
		const { seqs, cursors } = await run([[unknown, future], [event(1)]], 1);

		expect(seqs).toEqual([1]);
		expect(cursors).toEqual([null, null]);
	});

	it('skips and reports invalid messages, moving the cursor', async () => {
		const onInvalidMessage = vi.fn();
		const invalid = frame({ seq: 2, value: 42 }, '#event');
		const { seqs, cursors } = await run([[event(1), invalid], [event(3)]], 2, { onInvalidMessage });

		expect(seqs).toEqual([1, 3]);
		expect(cursors).toEqual([null, '2']);
		expect(onInvalidMessage).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ name: 'ValidationError' }),
			{ $type: 'com.example.subscribeEvents#event', seq: 2, value: 42 },
		);
	});

	it('fills in defaults', async () => {
		await using server = await startServer();
		const messages = subscribe(events, { service: server.url });

		const first = messages.next();
		const { socket } = await server.accept();
		socket.send(frame({ seq: 1 }, '#event'));

		await expect(first).resolves.toMatchObject({ value: { value: 'default' } });
		await messages.return();
	});
});

describe('resuming', () => {
	it.each([
		{
			name: 'starts from the live tip, then resumes from the last message',
			script: [[], [info, event(7)], [event(8)]],
			cursors: [null, null, '7'],
			seqs: [7, 8],
		},
		{
			name: 'starts after the given cursor',
			cursor: 5,
			script: [[event(5), event(9)], [event(10)]],
			cursors: ['5', '9'],
			seqs: [9, 10],
		},
		{
			name: 'starts from a cursor that does not compare with the ones sent',
			cursor: 1e15,
			script: [
				[event(1), event(2)],
				[event(2), event(3)],
			],
			cursors: ['1000000000000000', '2'],
			seqs: [1, 2, 3],
		},
		{
			name: 'starts from the beginning',
			cursor: 0,
			script: [[event(1)]],
			cursors: ['0'],
			seqs: [1],
		},
		{
			name: 'leaves out duplicates from switching over to live messages',
			script: [[event(1), event(2), event(2), event(3)]],
			cursors: [null],
			seqs: [1, 2, 3],
		},
	])('$name', async ({ cursor, script, cursors, seqs }) => {
		await expect(run(script, seqs.length, { cursor })).resolves.toEqual({ seqs, cursors });
	});

	it('does not repeat buffered messages after reconnecting', async () => {
		await using server = await startServer();
		const messages = subscribe(events, { service: server.url, backoff: FAST_BACKOFF });

		const first = messages.next();
		const before = await server.accept();
		for (const seq of [1, 2, 3]) {
			before.socket.send(event(seq));
		}
		before.socket.close();
		await before.closed;

		for (const seq of [1, 2, 3]) {
			const next = seq === 1 ? first : messages.next();
			await expect(next).resolves.toMatchObject({ value: { seq } });
		}

		const last = messages.next();
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe('3');
		after.socket.send(event(3));
		after.socket.send(event(4));
		await expect(last).resolves.toMatchObject({ value: { seq: 4 } });

		await messages.return();
	});

	it.each([
		{ name: 'the built-in WebSocket', WebSocket: globalThis.WebSocket },
		{ name: 'ws', WebSocket: NodeWebSocket },
	])('delivers everything in order when overloaded, using $name', async ({ WebSocket }) => {
		await using server = await startServer();

		const total = 5_000;
		const serve = async () => {
			while (true) {
				const { socket, url } = await server.accept();
				for (let seq = Number(url.searchParams.get('cursor')); seq <= total; seq++) {
					socket.send(event(seq));
				}
			}
		};
		void serve();

		const seqs: number[] = [];
		const options = {
			service: server.url,
			cursor: 0,
			WebSocket,
			backoff: FAST_BACKOFF,
			maxBufferedBytes: 50_000,
		};

		for await (const message of subscribe(events, options)) {
			if ('seq' in message && message.seq !== 0 && seqs.push(message.seq) === total) {
				break;
			}
			if (seqs.length % 100 === 0) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		}

		expect(seqs).toEqual(Array.from({ length: total }, (_, i) => i + 1));
	});

	it('supports cursors that are not sequences', async () => {
		await using server = await startServer();
		const messages = subscribe(revisions, {
			service: server.url,
			cursor: 'a',
			cursorOf: ({ rev }) => rev,
			backoff: FAST_BACKOFF,
		});

		const first = messages.next();
		const before = await server.accept();
		expect(before.url.searchParams.get('cursor')).toBe('a');
		before.socket.send(frame({ rev: 'b' }));
		await expect(first).resolves.toMatchObject({ value: { rev: 'b' } });
		before.socket.close();

		const second = messages.next();
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe('b');
		after.socket.send(frame({ rev: 'b' }));
		after.socket.send(frame({ rev: 'c' }));
		await expect(second).resolves.toMatchObject({ value: { rev: 'c' } });

		await messages.return();
	});
});

describe('interruptions', () => {
	it.each([
		{
			name: 'an error from the server',
			script: [[error('FutureCursor')]],
			thrown: { error: 'FutureCursor' },
		},
		{ name: 'an invalid frame', script: [[new Uint8Array([0x01])]], thrown: { reason: 'invalid_frame' } },
		{
			name: 'a sequence that starts over',
			script: [[event(1_000)], [event(1), event(2)]],
			thrown: { reason: 'sequence_reset' },
		},
	])('throws on $name', async ({ script, thrown }) => {
		await expect(run(script, 3)).rejects.toMatchObject(thrown);
	});

	it('reconnects after being too slow', async () => {
		const onInterrupt = vi.fn();
		const { seqs, cursors } = await run([[event(1), error('ConsumerTooSlow')], [event(2)]], 2, {
			onInterrupt,
		});

		expect(seqs).toEqual([1, 2]);
		expect(cursors).toEqual([null, '1']);
		expect(onInterrupt).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ name: 'SubscriptionError', error: 'ConsumerTooSlow', message: 'go away' }),
			{ attempt: 0, delay: expect.any(Number) },
		);
	});

	it.each([
		{ name: 'from the beginning', cursor: 0, cursors: ['999', '0'] },
		{ name: 'from the live tip', cursor: undefined, cursors: ['999', null] },
	])('can recover $name', async ({ cursor, cursors }) => {
		const result = await run([[error('FutureCursor')], [event(1), event(2)]], 2, {
			cursor: 999,
			recover: async (err) => {
				return err instanceof SubscriptionError && err.error === 'FutureCursor' ? { cursor } : undefined;
			},
		});

		expect(result).toEqual({ seqs: [1, 2], cursors });
	});

	it('can recover from a sequence that starts over', async () => {
		const { seqs, cursors } = await run([[event(1_000)], [event(1)], [event(1), event(2)]], 3, {
			recover: (err) => (err instanceof ProtocolError ? { cursor: 0 } : undefined),
		});

		expect(seqs).toEqual([1_000, 1, 2]);
		expect(cursors).toEqual([null, '1000', '0']);
	});

	it('can give up', async () => {
		const recover = vi.fn((_err: unknown, { attempt }: { attempt: number }) => {
			return attempt >= 2 ? false : undefined;
		});

		await expect(
			subscribe(events, { service: 'ws://127.0.0.1:1', backoff: FAST_BACKOFF, recover }).next(),
		).rejects.toBeInstanceOf(ConnectionError);
		expect(recover).toHaveBeenCalledTimes(3);
	});

	it('rejects with the abort reason', async () => {
		await using server = await startServer();
		const controller = new AbortController();
		const reason = new Error(`stop`);

		const first = subscribe(events, { service: server.url, signal: controller.signal }).next();
		const { closed } = await server.accept();
		controller.abort(reason);

		await expect(first).rejects.toBe(reason);
		await closed;
	});

	describe('without a cursor', () => {
		it('finishes once the server is done', async () => {
			await using server = await startServer();
			const messages = subscribeLogs(server);

			const first = messages.next();
			const { socket } = await server.accept();
			socket.send(frame({ line: 'one' }));
			socket.close(1000);

			await expect(first).resolves.toMatchObject({ value: { line: 'one' } });
			await expect(messages.next()).resolves.toEqual({ done: true, value: undefined });
		});

		it('reconnects until the first message', async () => {
			await using server = await startServer();
			const messages = subscribeLogs(server);

			const first = messages.next();
			const before = await server.accept();
			before.socket.terminate();
			const after = await server.accept();
			after.socket.send(frame({ line: 'one' }));
			await first;

			const second = messages.next();
			after.socket.terminate();
			await expect(second).rejects.toBeInstanceOf(ConnectionError);
		});

		it('reconnects again if the next connection had no messages', async () => {
			await using server = await startServer();
			const messages = subscribeLogs(server, {
				recover: vi.fn<() => true | undefined>().mockReturnValueOnce(true),
			});

			const first = messages.next();
			const before = await server.accept();
			before.socket.send(frame({ line: 'one' }));
			await first;

			const second = messages.next();
			before.socket.terminate();
			(await server.accept()).socket.terminate();
			const after = await server.accept();
			after.socket.send(frame({ line: 'two' }));
			await expect(second).resolves.toMatchObject({ value: { line: 'two' } });

			await messages.return();
		});

		it('reconnects regardless when told to', async () => {
			await using server = await startServer();
			const messages = subscribeLogs(server, { recover: () => true });

			const first = messages.next();
			const before = await server.accept();
			before.socket.send(frame({ line: 'one' }));
			await first;

			const second = messages.next();
			before.socket.terminate();
			const after = await server.accept();
			after.socket.send(frame({ line: 'two' }));
			await expect(second).resolves.toMatchObject({ value: { line: 'two' } });

			await messages.return();
		});
	});
});

it('derives the options from the schema', () => {
	const service = 'wss://example.com';

	expectTypeOf({ service }).toExtend<SubscribeOptions<typeof events>>();
	expectTypeOf({ service, cursor: 5 }).toExtend<SubscribeOptions<typeof events>>();
	expectTypeOf({ service, cursor: 'a' }).not.toExtend<SubscribeOptions<typeof events>>();

	// there's no convention for reading other kinds of cursors
	expectTypeOf({ service }).not.toExtend<SubscribeOptions<typeof revisions>>();
	expectTypeOf({
		service,
		cursorOf: (message: { rev: string }) => message.rev,
	}).toExtend<SubscribeOptions<typeof revisions>>();

	expectTypeOf({ service }).not.toExtend<SubscribeOptions<typeof logs>>();
	expectTypeOf({ service, params: { job: 'x' } }).toExtend<SubscribeOptions<typeof logs>>();

	// @ts-expect-error there's no cursor to give
	subscribe(logs, { service, params: { job: 'x' }, cursor: 5 });
	// @ts-expect-error nor one to recover from
	subscribe(logs, { service, params: { job: 'x' }, recover: () => ({ cursor: 5 }) });
	// @ts-expect-error the position is what decides on the cursor
	subscribe(events, { service, params: { cursor: 5 } });
});
