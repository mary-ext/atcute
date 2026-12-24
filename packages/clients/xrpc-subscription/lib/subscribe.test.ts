import { ComAtprotoSyncSubscribeRepos } from '@atcute/atproto';
import { encode } from '@atcute/cbor';
import { FAST_BACKOFF, type TestServer, play, startServer } from '@atcute/internal-test-ws';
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

import { SubscriptionError } from './errors.ts';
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

/** has a param that's required, and no cursor */
const logs = subscription('com.example.subscribeLogs', {
	params: object({ job: string() }),
	message: object({ line: string() }),
});

const frame = (body: object, t?: string) => concat([encode({ op: 1, t }), encode(body)]);
const event = (seq: unknown) => frame({ seq, value: 'x' }, '#event');
const unknown = frame({ seq: 99 }, '#future');
const error = (name: string) => concat([encode({ op: -1 }), encode({ error: name, message: 'go away' })]);

/** never settles */
const pending = () => new Promise<never>(() => {});

type Script = (Uint8Array | string)[][];

interface RunOptions extends Partial<SubscribeOptions<typeof events>> {
	/** cursor to start from */
	cursor?: number;
}

/** takes `count` events off a scripted server; gives their sequences, and the cursor of each connection */
const run = async (script: Script, count: number, { cursor, ...options }: RunOptions = {}) => {
	await using server = await startServer();

	const take = async () => {
		const seqs: number[] = [];

		for await (const message of subscribe(events, {
			service: server.url,
			params: () => ({ cursor }),
			backoff: FAST_BACKOFF,
			...options,
		})) {
			if ('seq' in message) {
				if (seqs.push(message.seq) === count) {
					break;
				}

				cursor = message.seq;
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

	it('throws on an invalid url', () => {
		expect(() => subscribe(events, { service: 'nope' })).toThrow(TypeError);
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
	it('skips unknown types and frames', async () => {
		const future = concat([encode({ op: 2 }), encode({})]);
		const { seqs } = await run([[unknown, future, event(1)]], 1);

		expect(seqs).toEqual([1]);
	});

	it('skips and reports invalid messages', async () => {
		const onInvalidMessage = vi.fn();
		const invalid = frame({ seq: 2, value: 42 }, '#event');
		const { seqs } = await run([[event(1), invalid, event(3)]], 2, { onInvalidMessage });

		expect(seqs).toEqual([1, 3]);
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
	it('waits for buffered messages, so that params can depend on them', async () => {
		await using server = await startServer();
		let cursor: number | undefined;
		await using messages = subscribe(events, {
			service: server.url,
			params: () => ({ cursor }),
			backoff: FAST_BACKOFF,
		});

		const first = messages.next();
		const before = await server.accept();
		expect(before.url.search).toBe('');
		for (const seq of [1, 2, 3]) {
			before.socket.send(event(seq));
		}
		before.socket.close();
		await before.closed;

		for (const seq of [1, 2, 3]) {
			const next = seq === 1 ? first : messages.next();
			await expect(next).resolves.toMatchObject({ value: { seq } });
			cursor = seq;
		}

		const last = messages.next();
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe('3');
		after.socket.send(event(4));
		await expect(last).resolves.toMatchObject({ value: { seq: 4 } });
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
				for (let seq = Number(url.searchParams.get('cursor')) + 1; seq <= total; seq++) {
					socket.send(event(seq));
				}
			}
		};
		void serve();

		const seqs: number[] = [];
		let cursor = 0;
		const options = {
			service: server.url,
			params: () => ({ cursor }),
			WebSocket,
			backoff: FAST_BACKOFF,
			maxBufferedBytes: 50_000,
		};

		for await (const message of subscribe(events, options)) {
			if ('seq' in message) {
				cursor = message.seq;
				if (seqs.push(cursor) === total) {
					break;
				}
			}
			if (seqs.length % 100 === 0) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		}

		expect(seqs).toEqual(Array.from({ length: total }, (_, i) => i + 1));
	});
});

describe('interruptions', () => {
	it.each([
		{
			name: 'an error from the server',
			script: [[error('FutureCursor')]],
			thrown: { error: 'FutureCursor' },
		},
		{ name: 'an invalid frame', script: [[new Uint8Array([0x01])]], thrown: { name: 'ProtocolError' } },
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
			{
				attempt: 0,
				url: expect.stringContaining('/xrpc/com.example.subscribeEvents'),
				connected: true,
				delay: expect.any(Number),
			},
		);
	});

	it('can recover from a different cursor', async () => {
		await using server = await startServer();
		let cursor = 999;
		await using messages = subscribe(events, {
			service: server.url,
			params: () => ({ cursor }),
			backoff: FAST_BACKOFF,
			recover: async (err) => {
				if (err instanceof SubscriptionError && err.error === 'FutureCursor') {
					cursor = 0;
					return true;
				}
			},
		});

		const first = messages.next();
		const cursors = await play(server, [[error('FutureCursor')], [event(1)]]);
		await expect(first).resolves.toMatchObject({ value: { seq: 1 } });
		expect(cursors).toEqual(['999', '0']);
	});

	it('handles the replaced error everywhere', async () => {
		const replacement = new SubscriptionError('ConsumerTooSlow');
		const mapError = vi.fn(async () => replacement);
		const onInterrupt = vi.fn();
		const recover = vi.fn((_err: unknown, { attempt }: { attempt: number }) => {
			return attempt >= 1 ? false : undefined;
		});

		const messages = subscribe(events, {
			service: 'ws://127.0.0.1:1',
			backoff: FAST_BACKOFF,
			mapError,
			onInterrupt,
			recover,
		});

		await expect(messages.next()).rejects.toBe(replacement);
		expect(mapError).toHaveBeenCalledWith(
			expect.objectContaining({ name: 'ConnectionError' }),
			expect.objectContaining({ connected: false, url: expect.any(String) }),
		);
		expect(recover.mock.calls.map(([err]) => err)).toEqual([replacement, replacement]);
		expect(onInterrupt).toHaveBeenCalledExactlyOnceWith(replacement, expect.anything());
	});

	it('can give up', async () => {
		const recover = vi.fn((_err: unknown, { attempt }: { attempt: number }) => {
			return attempt >= 2 ? false : undefined;
		});

		await expect(
			subscribe(events, { service: 'ws://127.0.0.1:1', backoff: FAST_BACKOFF, recover }).next(),
		).rejects.toBeInstanceOf(ConnectionError);
		expect(recover).toHaveBeenCalledTimes(3);
		expect(recover.mock.calls[0]![1]).toEqual({
			attempt: 0,
			url: 'ws://127.0.0.1:1/xrpc/com.example.subscribeEvents',
			connected: false,
			signal: expect.any(AbortSignal),
		});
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

describe('reconnect()', () => {
	it('evaluates functions again during a pending read', async () => {
		await using server = await startServer();
		const onInterrupt = vi.fn();
		let kinds = ['a'];
		await using messages = subscribe(events, {
			service: server.url,
			params: () => ({ kinds }),
			onInterrupt,
		});

		const first = messages.next();
		const before = await server.accept();
		kinds = ['b'];
		messages.reconnect();
		await before.closed;

		const after = await server.accept();
		expect(after.url.search).toBe('?kinds=b');
		after.socket.send(event(1));
		await expect(first).resolves.toMatchObject({ value: { seq: 1 } });
		expect(onInterrupt).not.toHaveBeenCalled();
	});

	it('waits for the message being handled, but drops what was buffered', async () => {
		await using server = await startServer();
		let cursor = 0;
		await using messages = subscribe(events, { service: server.url, params: () => ({ cursor }) });

		const first = messages.next();
		const before = await server.accept();
		before.socket.send(event(1));
		before.socket.send(event(2));
		await first;
		messages.reconnect();
		cursor = 1;

		const second = messages.next();
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe('1');
		after.socket.send(event(3));
		await expect(second).resolves.toMatchObject({ value: { seq: 3 } });
	});

	it('does not wait for a decision on recovering', async () => {
		await using server = await startServer();
		const recover = vi.fn(pending);
		await using messages = subscribe(events, { service: server.url, recover });

		const first = messages.next();
		(await server.accept()).socket.terminate();
		await vi.waitUntil(() => recover.mock.calls.length > 0);
		messages.reconnect();

		(await server.accept()).socket.send(event(1));
		await expect(first).resolves.toMatchObject({ value: { seq: 1 } });
	});

	it('does nothing before iteration starts', async () => {
		await using server = await startServer();
		await using messages = subscribe(events, { service: server.url });
		messages.reconnect();

		const first = messages.next();
		(await server.accept()).socket.send(event(1));
		await expect(first).resolves.toMatchObject({ value: { seq: 1 } });
	});
});

describe('close()', () => {
	it.each(['close', 'return'] as const)('finishes a pending read, using %s()', async (method) => {
		await using server = await startServer();
		const messages = subscribe(events, { service: server.url, signal: new AbortController().signal });

		const first = messages.next();
		const { closed } = await server.accept();
		await messages[method]();

		await expect(first).resolves.toEqual({ done: true, value: undefined });
		await expect(messages.next()).resolves.toEqual({ done: true, value: undefined });
		await closed;
	});

	it('finishes the loop it was called from', async () => {
		await using server = await startServer();
		const messages = subscribe(events, { service: server.url });

		const loop = async () => {
			const seqs: number[] = [];
			for await (const message of messages) {
				if ('seq' in message) {
					seqs.push(message.seq);
				}
				await messages.close();
			}
			return seqs;
		};

		const [seqs] = await Promise.all([loop(), play(server, [[event(1), event(2)]])]);
		expect(seqs).toEqual([1]);
	});

	it('does not connect when closed beforehand', async () => {
		const WebSocket = vi.fn();
		const messages = subscribe(events, { service: 'ws://test', WebSocket });
		await messages.close();

		await expect(messages.next()).resolves.toEqual({ done: true, value: undefined });
		expect(WebSocket).not.toHaveBeenCalled();
	});

	it('does not wait for params or a recovery', async () => {
		for (const options of [
			{ service: 'ws://127.0.0.1:1', params: pending },
			{ service: 'ws://127.0.0.1:1', recover: vi.fn(pending) },
		]) {
			const messages = subscribe(events, options);
			const first = messages.next();
			if (options.recover !== undefined) {
				await vi.waitUntil(() => options.recover.mock.calls.length > 0);
			}

			await messages.close();
			await expect(first).resolves.toEqual({ done: true, value: undefined });
		}
	});
});

it('derives the options from the schema', () => {
	const service = 'wss://example.com';

	expectTypeOf({ service }).toExtend<SubscribeOptions<typeof events>>();
	expectTypeOf({ service, params: { cursor: 5 } }).toExtend<SubscribeOptions<typeof events>>();
	expectTypeOf({ service, params: () => ({ cursor: 5 }) }).toExtend<SubscribeOptions<typeof events>>();
	expectTypeOf({ service, params: { cursor: 'a' } }).not.toExtend<SubscribeOptions<typeof events>>();

	expectTypeOf({ service }).not.toExtend<SubscribeOptions<typeof logs>>();
	expectTypeOf({ service, params: { job: 'x' } }).toExtend<SubscribeOptions<typeof logs>>();
});
