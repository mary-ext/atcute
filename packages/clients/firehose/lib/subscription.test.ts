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
} from '@atcute/lexicons/validations';
import { concat } from '@atcute/uint8array';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FAST_RECONNECT, type TestServer, startServer } from './_test-util/ws-server.ts';
import { FirehoseError, FirehoseSubscription } from './subscription.ts';
import type { FirehoseSubscriptionOptions } from './types.ts';

const schema = (subprotocol?: XRPCSubprotocol) => {
	return subscription('com.example.subscribeEvents', {
		params: object({ cursor: optional(integer()), kinds: optional(array(string())) }),
		message: object({
			$type: optional(literal('com.example.subscribeEvents#event')),
			value: integer(),
		}),
		subprotocol,
	});
};

const event = (value: unknown) => ({ $type: 'com.example.subscribeEvents#event', value });

/** encodes an event for a `xrpc.v0.cbor` stream */
const frame = (value: unknown) => concat([encode({ op: 1, t: '#event' }), encode({ value })]);

/** iterates over a new subscription to the server */
const subscribe = (
	{ url }: Pick<TestServer, 'url'>,
	options?: Partial<FirehoseSubscriptionOptions<ReturnType<typeof schema>>>,
) => {
	const firehose = new FirehoseSubscription({ service: url, nsid: schema(), params: {}, ...options });

	return firehose[Symbol.asyncIterator]();
};

describe('framing', () => {
	it.each([
		{
			name: 'legacy framing when no subprotocol is declared',
			offers: [],
			message: frame(42),
		},
		{
			name: 'the subprotocol declared by the schema',
			declared: 'xrpc.v1.json' as const,
			offers: ['xrpc.v1.json'],
			message: JSON.stringify({ $type: 'message', payload: event(42) }),
		},
		{
			name: 'the subprotocol from the options over the one from the schema',
			declared: 'xrpc.v1.json' as const,
			configured: 'xrpc.v1.cbor' as const,
			offers: ['xrpc.v1.cbor'],
			message: encode({ $type: 'message', payload: event(42) }),
		},
	])('uses $name', async ({ declared, configured, offers, message }) => {
		const offered: string[] = [];
		await using server = await startServer({
			handleProtocols(protocols) {
				offered.push(...protocols);
				return offered[0]!;
			},
		});

		const events = subscribe(server, {
			nsid: schema(declared),
			subprotocol: configured,
		});

		const { socket } = await server.accept();
		socket.send(message);

		await expect(events.next()).resolves.toEqual({ done: false, value: event(42) });
		expect(offered).toEqual(offers);

		await events.return?.();
	});

	it('reports a connection error when the server declines the subprotocol', async () => {
		await using server = await startServer({ handleProtocols: () => false });

		const failed = Promise.withResolvers<unknown>();
		const onConnectionOpen = vi.fn();

		const events = subscribe(server, {
			nsid: schema('xrpc.v1.json'),
			ws: { maxRetries: 0 },
			onConnectionOpen,
			onConnectionError: failed.resolve,
		});

		await failed.promise;
		await events.return?.();

		expect(onConnectionOpen).not.toHaveBeenCalled();
	});
});

describe('messages', () => {
	it('skips messages it cannot deliver, reporting why', async () => {
		await using server = await startServer();

		const errors: unknown[] = [];
		const events = subscribe(server, { onError: (err) => void errors.push(err) });

		const { socket } = await server.accept();
		// valid CBOR, but not a frame header
		socket.send(new Uint8Array([0x01]));
		socket.send(frame('not an integer'));
		socket.send(concat([encode({ op: -1 }), encode({ error: 'ConsumerTooSlow', message: 'go away' })]));
		socket.send(frame(1));

		await expect(events.next()).resolves.toEqual({ done: false, value: event(1) });
		expect(errors).toEqual([
			expect.objectContaining({ message: 'failed to decode frame', cause: expect.any(Error) }),
			expect.objectContaining({ name: 'ValidationError' }),
			expect.objectContaining({ error: 'ConsumerTooSlow', message: 'go away' }),
		]);
		expect(errors[2]).toBeInstanceOf(FirehoseError);

		await events.return?.();
	});

	it('delivers messages as is when validation is off', async () => {
		await using server = await startServer();
		const events = subscribe(server, { validateEvents: false });

		const { socket } = await server.accept();
		socket.send(frame('not an integer'));

		await expect(events.next()).resolves.toEqual({ done: false, value: event('not an integer') });
		await events.return?.();
	});
});

describe('params', () => {
	it('serializes arrays as repeated keys, leaving out undefined', async () => {
		await using server = await startServer();
		const events = subscribe(server, {
			params: { kinds: ['commit', 'identity'], cursor: undefined },
		});

		const { url } = await server.accept();
		expect(url.pathname + url.search).toBe('/xrpc/com.example.subscribeEvents?kinds=commit&kinds=identity');

		await events.return?.();
	});

	it('evaluates a function on every connection attempt', async () => {
		await using server = await startServer();

		let cursor = 1;
		const events = subscribe(server, {
			params: async () => ({ cursor: cursor++ }),
			ws: FAST_RECONNECT,
		});

		for (const expected of ['1', '2', '3']) {
			const { socket, url } = await server.accept();
			expect(url.searchParams.get('cursor')).toBe(expected);
			socket.close();
		}

		await events.return?.();
	});

	it('reports a rejected function as a connection error, then tries again', async () => {
		await using server = await startServer();

		const params = vi.fn(async () => ({ cursor: 5 })).mockRejectedValueOnce(new Error(`no cursor`));
		const onConnectionError = vi.fn();

		const events = subscribe(server, {
			params,
			onConnectionError,
			ws: FAST_RECONNECT,
		});

		const { url } = await server.accept();
		expect(url.searchParams.get('cursor')).toBe('5');
		expect(onConnectionError).toHaveBeenCalledTimes(1);

		await events.return?.();
	});
});

describe('lifecycle', () => {
	it('shares a connection between iterators, closing it along with the last one', async () => {
		await using server = await startServer();
		const firehose = new FirehoseSubscription({ service: server.url, nsid: schema(), params: {} });

		const first = firehose[Symbol.asyncIterator]();
		const second = firehose[Symbol.asyncIterator]();
		const { socket, closed } = await server.accept();

		socket.send(frame(1));
		await expect(first.next()).resolves.toMatchObject({ value: { value: 1 } });
		await expect(second.next()).resolves.toMatchObject({ value: { value: 1 } });

		await first.return?.();
		socket.send(frame(2));
		await expect(second.next()).resolves.toMatchObject({ value: { value: 2 } });

		await second.return?.();
		await closed;
	});

	it('reconnects with the updated options, keeping its iterators', async () => {
		await using server = await startServer();
		const firehose = new FirehoseSubscription({
			service: server.url,
			nsid: schema(),
			params: { cursor: 1 },
		});

		const events = firehose[Symbol.asyncIterator]();
		const before = await server.accept();
		expect(before.url.searchParams.get('cursor')).toBe('1');

		firehose.updateOptions({ params: { cursor: 2 } });
		expect(firehose.getOptions()).toMatchObject({ service: server.url, params: { cursor: 2 } });

		await before.closed;
		const after = await server.accept();
		expect(after.url.searchParams.get('cursor')).toBe('2');

		after.socket.send(frame(1));
		await expect(events.next()).resolves.toMatchObject({ value: { value: 1 } });

		await events.return?.();
	});

	it('rejects iteration and disconnects when the signal aborts', async () => {
		await using server = await startServer();
		const controller = new AbortController();
		const reason = new Error(`stop`);

		const events = subscribe(server, { signal: controller.signal });
		const next = events.next();

		const { closed } = await server.accept();
		controller.abort(reason);

		await expect(next).rejects.toBe(reason);
		await closed;
	});

	describe('without a connection', () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it.each(['before subscribing', 'while params are pending'])(
			'never connects when aborted %s',
			async (when) => {
				const WebSocket = vi.fn();
				const controller = new AbortController();
				const reason = new Error(`stop`);
				const pending = Promise.withResolvers<{ cursor: number }>();

				if (when === 'before subscribing') {
					controller.abort(reason);
				}

				const events = subscribe(
					{ url: 'ws://127.0.0.1' },
					{
						params: () => pending.promise,
						signal: controller.signal,
						ws: { WebSocket },
					},
				);
				const next = expect(events.next()).rejects.toBe(reason);

				await vi.runOnlyPendingTimersAsync();
				controller.abort(reason);
				pending.resolve({ cursor: 1 });

				await next;
				await vi.runAllTimersAsync();
				expect(WebSocket).not.toHaveBeenCalled();
			},
		);
	});
});
