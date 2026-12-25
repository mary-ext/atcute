import { getEventListeners } from 'node:events';

import { FAST_BACKOFF, startRejecting, startServer } from '@atcute/internal-test-ws';

import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';

import { ConnectionError } from './errors.ts';
import type { WebSocketLike } from './types.ts';
import { type Interruption, type WebSocketOptions, websocket } from './websocket.ts';

const implementations = [
	{ name: 'the built-in WebSocket', WebSocket: globalThis.WebSocket },
	{ name: 'ws', WebSocket: NodeWebSocket },
];

/** in-memory socket, for what depends on timing or on the implementation */
class FakeSocket implements WebSocketLike {
	static instances: FakeSocket[] = [];

	readyState = 0;
	binaryType: unknown;

	onopen: ((event: any) => any) | null = null;
	onmessage: ((event: any) => any) | null = null;
	onerror: ((event: any) => any) | null = null;
	onclose: ((event: any) => any) | null = null;

	send = vi.fn();

	constructor() {
		FakeSocket.instances.push(this);
	}

	open() {
		this.readyState = 1;
		this.onopen?.({});
	}

	receive(data: string) {
		this.onmessage?.({ data });
	}

	close(code = 1000) {
		if (this.readyState !== 3) {
			this.readyState = 3;
			this.onclose?.({ code, reason: '' });
		}
	}
}

class PausableSocket extends FakeSocket {
	pause = vi.fn();
	resume = vi.fn();
}

class PingableSocket extends FakeSocket {
	ping = vi.fn();
	pong: (() => void) | undefined;

	addEventListener(_type: 'pong', listener: () => void) {
		this.pong = listener;
	}
}

/** never gets an answer to its close */
class UnresponsiveSocket extends FakeSocket {
	terminate = vi.fn();

	override close() {
		this.readyState = 2;
	}
}

/** waits for the first connection */
const firstSocket = async <T extends FakeSocket>(type: new (...args: unknown[]) => T): Promise<T> => {
	const socket = await vi.waitUntil(() => FakeSocket.instances[0], { interval: 1 });
	assert(socket instanceof type);

	return socket;
};

const latestSocket = () => FakeSocket.instances.at(-1)!;

/** starts iterating, collecting the delays before each reconnection */
const startFake = (options?: WebSocketOptions) => {
	const delays: number[] = [];
	const onInterrupt = (_error: unknown, { delay }: Interruption) => void delays.push(delay);
	const frames = websocket('ws://test', { WebSocket: FakeSocket, onInterrupt, ...options });
	const first = frames.next();
	first.catch(() => {});

	return { delays, frames, first };
};

afterEach(() => {
	FakeSocket.instances = [];
	vi.useRealTimers();
});

describe.each(implementations)('with $name', ({ WebSocket }) => {
	const open = (url: string | (() => string | Promise<string>), options?: WebSocketOptions) => {
		return websocket(url, { WebSocket, backoff: FAST_BACKOFF, ...options });
	};

	it('yields text and binary frames', async () => {
		await using server = await startServer();
		const frames = open(server.url);

		const first = frames.next();
		const { socket } = await server.accept();
		socket.send('hello');
		socket.send(new Uint8Array([1, 2, 3]));

		await expect(first).resolves.toEqual({ done: false, value: 'hello' });
		await expect(frames.next()).resolves.toEqual({ done: false, value: new Uint8Array([1, 2, 3]) });

		await frames.return();
	});

	it('disconnects when the consumer stops', async () => {
		await using server = await startServer();
		const frames = open(server.url);

		const first = frames.next();
		const { socket, closed } = await server.accept();
		socket.send('hello');
		await first;

		await frames.return();
		await closed;
	});

	it('yields what was received before reconnecting', async () => {
		await using server = await startServer();
		const url = vi.fn(() => server.url);
		const frames = open(url);

		const first = frames.next();
		const before = await server.accept();
		before.socket.send('a');
		before.socket.send('b');
		before.socket.close(1001);
		await before.closed;

		await expect(first).resolves.toMatchObject({ value: 'a' });
		await expect(frames.next()).resolves.toMatchObject({ value: 'b' });
		expect(url).toHaveBeenCalledTimes(1);

		const third = frames.next();
		const after = await server.accept();
		after.socket.send('c');
		await expect(third).resolves.toMatchObject({ value: 'c' });
		expect(url).toHaveBeenCalledTimes(2);

		await frames.return();
	});

	it('finishes on a normal close', async () => {
		await using server = await startServer();
		const frames = open(server.url);

		const first = frames.next();
		const { socket } = await server.accept();
		socket.send('last');
		socket.close(1000);

		await expect(first).resolves.toMatchObject({ value: 'last' });
		await expect(frames.next()).resolves.toEqual({ done: true, value: undefined });
	});

	it('sends headers and protocols, evaluating the headers on every attempt', async () => {
		await using server = await startServer({ handleProtocols: () => 'b' });

		let token = 0;
		const frames = open(server.url, {
			protocols: ['a', 'b'],
			headers: async () => ({ authorization: `Bearer ${++token}` }),
		});

		const first = frames.next();
		const before = await server.accept();
		expect(before.headers).toMatchObject({
			authorization: 'Bearer 1',
			'sec-websocket-protocol': expect.stringMatching(/^a, ?b$/),
		});
		before.socket.close(1001);

		const after = await server.accept();
		expect(after.headers).toMatchObject({ authorization: 'Bearer 2' });
		after.socket.send('hello');
		await first;

		await frames.return();
	});

	it('replaces a connection that went idle', async () => {
		await using server = await startServer();
		const onInterrupt = vi.fn();
		const frames = open(server.url, { idleTimeout: 10, onInterrupt });

		const first = frames.next();
		await server.accept();
		const { socket } = await server.accept();
		socket.send('hello');

		await expect(first).resolves.toMatchObject({ value: 'hello' });
		expect(onInterrupt.mock.calls[0]).toMatchObject([{ reason: 'idle' }, { attempt: 0, delay: 0 }]);

		await frames.return();
	});

	it('throws once reconnecting is declined', async () => {
		const shouldReconnect = vi.fn((_error: unknown, { attempt }: { attempt: number }) => attempt < 2);
		const frames = open('ws://127.0.0.1:1', { shouldReconnect });

		await expect(frames.next()).rejects.toMatchObject({ name: 'ConnectionError', reason: 'failed' });
		expect(shouldReconnect.mock.calls.map(([, info]) => info.attempt)).toEqual([0, 1, 2]);
	});

	it('disconnects and rejects when aborted', async () => {
		await using server = await startServer();
		const controller = new AbortController();
		const reason = new Error(`stop`);
		const frames = open(server.url, { signal: controller.signal });

		const first = frames.next();
		const { closed } = await server.accept();
		controller.abort(reason);

		await expect(first).rejects.toBe(reason);
		await closed;
		expect(getEventListeners(controller.signal, 'abort')).toEqual([]);
	});

	it('disconnects right away when aborted while a frame is being handled', async () => {
		await using server = await startServer();
		const controller = new AbortController();
		const reason = new Error(`stop`);
		const frames = open(server.url, { signal: controller.signal });

		const first = frames.next();
		const { socket, closed } = await server.accept();
		socket.send('a');
		socket.send('b');
		await first;

		controller.abort(reason);
		await closed;
		await expect(frames.next()).rejects.toBe(reason);
	});

	it('loses nothing while keeping the buffer bounded', async () => {
		await using server = await startServer();

		const total = 2_000;
		const padding = 'x'.repeat(1_000);
		const serve = async () => {
			while (true) {
				const { socket, url } = await server.accept();
				for (let i = Number(url.searchParams.get('from')); i < total; i++) {
					socket.send(`${i} ${padding}`);
				}
			}
		};
		void serve();

		const seen: number[] = [];
		const reasons = new Set<unknown>();

		const frames = open(() => `${server.url}/?from=${seen.length}`, {
			maxBufferedBytes: 100_000,
			onInterrupt: (error) => {
				assert(error instanceof ConnectionError);
				reasons.add(error.reason);
			},
		});

		for await (const frame of frames) {
			assert(typeof frame === 'string');
			if (seen.push(parseInt(frame, 10)) === total) {
				break;
			}
			if (seen.length % 50 === 0) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		}

		expect(seen).toEqual(Array.from({ length: total }, (_, i) => i));
		expect([...reasons]).toEqual(WebSocket === NodeWebSocket ? [] : ['overflow']);
	});
});

it('receives pongs from ws', async () => {
	await using server = await startServer();
	// called again after every pong
	const idleTimeout = vi.fn(() => 300_000);
	const frames = websocket(server.url, { WebSocket: NodeWebSocket, idleTimeout, pingInterval: 1 });

	const first = frames.next();
	const { socket } = await server.accept();
	await vi.waitUntil(() => idleTimeout.mock.calls.length > 5);

	socket.send('hello');
	await first;
	await frames.return();
});

describe('throw()', () => {
	it('drops the connection and its buffer, then reconnects if allowed to', async () => {
		await using server = await startServer();
		const problem = new Error(`bad frame`);
		const shouldReconnect = vi.fn((error: unknown) => error === problem);
		const frames = websocket(server.url, { backoff: FAST_BACKOFF, shouldReconnect });

		const first = frames.next();
		const before = await server.accept();
		before.socket.send('bad');
		before.socket.send('dropped');
		await first;

		const next = frames.throw(problem);
		await before.closed;
		const after = await server.accept();
		after.socket.send('good');

		await expect(next).resolves.toEqual({ done: false, value: 'good' });
		expect(shouldReconnect).toHaveBeenCalledExactlyOnceWith(problem, {
			attempt: 0,
			connected: true,
			received: true,
		});

		await frames.return();
	});

	it('rejects with the error by default', async () => {
		await using server = await startServer();
		const problem = new Error(`bad frame`);
		const frames = websocket(server.url);

		const first = frames.next();
		const { socket, closed } = await server.accept();
		socket.send('bad');
		await first;

		await expect(frames.throw(problem)).rejects.toBe(problem);
		await closed;
	});
});

it('does not hold up an abort while deciding whether to reconnect', async () => {
	const controller = new AbortController();
	const reason = new Error(`stop`);
	const shouldReconnect = vi.fn(() => new Promise<never>(() => {}));

	const first = websocket('ws://127.0.0.1:1', { shouldReconnect, signal: controller.signal }).next();
	await vi.waitUntil(() => shouldReconnect.mock.calls.length > 0);
	controller.abort(reason);

	await expect(first).rejects.toBe(reason);
});

describe('mapRejection()', () => {
	it('replaces the error everywhere', async () => {
		await using server = await startRejecting(401, 'wrong password');
		const shouldReconnect = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
		const onInterrupt = vi.fn();
		const frames = websocket(server.url, {
			backoff: FAST_BACKOFF,
			headers: { authorization: 'Bearer 1' },
			mapRejection: async (response) => new Error(`${response.status} ${await response.text()}`),
			onInterrupt,
			shouldReconnect,
		});

		const rejection = expect.objectContaining({ message: '401 wrong password' });
		await expect(frames.next()).rejects.toEqual(rejection);
		expect(shouldReconnect.mock.calls.map(([error]) => error)).toEqual([rejection, rejection]);
		expect(onInterrupt).toHaveBeenCalledExactlyOnceWith(rejection, expect.anything());
		expect(server.requests).toMatchObject([{ authorization: 'Bearer 1' }, { authorization: 'Bearer 1' }]);
	});

	it.each([
		['the response does not tell', () => undefined],
		['it throws', () => Promise.reject(new SyntaxError(`not json`))],
	])('keeps the error if %s', async (_name, mapRejection) => {
		await using server = await startRejecting(503, '<html>');
		const frames = websocket(server.url, { mapRejection, shouldReconnect: () => false });

		await expect(frames.next()).rejects.toMatchObject({ name: 'ConnectionError', reason: 'failed' });
		expect(server.requests).toHaveLength(1);
	});

	it('keeps the error if the server is unreachable', async () => {
		const mapRejection = vi.fn();
		const frames = websocket('ws://127.0.0.1:1', { mapRejection, shouldReconnect: () => false });

		await expect(frames.next()).rejects.toMatchObject({ reason: 'failed' });
		expect(mapRejection).not.toHaveBeenCalled();
	});

	it('is not used for connections that were established', async () => {
		await using server = await startServer();
		const fetch = vi.fn();
		const frames = websocket(server.url, {
			fetch,
			mapRejection: () => new Error(`rejected`),
			shouldReconnect: () => false,
		});

		const first = frames.next();
		const { socket } = await server.accept();
		socket.close(1001);

		await expect(first).rejects.toMatchObject({ reason: 'closed' });
		expect(fetch).not.toHaveBeenCalled();
	});

	it('does not hold up an abort', async () => {
		await using server = await startRejecting(503, '');
		const controller = new AbortController();
		const reason = new Error(`stop`);
		const fetch = vi.fn(() => new Promise<never>(() => {}));

		const first = websocket(server.url, {
			fetch,
			mapRejection: () => undefined,
			signal: controller.signal,
		}).next();
		await vi.waitUntil(() => fetch.mock.calls.length > 0, { interval: 1 });
		controller.abort(reason);

		await expect(first).rejects.toBe(reason);
	});
});

describe('url', () => {
	it('is retried after a function throws', async () => {
		await using server = await startServer();
		const problem = new Error(`no url`);
		const onInterrupt = vi.fn();
		const url = vi.fn(async () => server.url).mockRejectedValueOnce(problem);
		const frames = websocket(url, { backoff: FAST_BACKOFF, onInterrupt });

		const first = frames.next();
		const { socket } = await server.accept();
		socket.send('hello');
		await first;

		expect(onInterrupt).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ reason: 'failed', cause: problem }),
			expect.objectContaining({ attempt: 0 }),
		);

		await frames.return();
	});

	it('is not retried when invalid', async () => {
		await expect(websocket('nope').next()).rejects.toMatchObject({ name: 'SyntaxError' });
	});

	it('does not hold up an abort', async () => {
		const controller = new AbortController();
		const reason = new Error(`stop`);
		const url = vi.fn(() => new Promise<string>(() => {}));

		const next = websocket(url, { signal: controller.signal, WebSocket: FakeSocket }).next();
		await vi.waitUntil(() => url.mock.calls.length > 0);
		controller.abort(reason);

		await expect(next).rejects.toBe(reason);
		expect(FakeSocket.instances).toEqual([]);
	});

	it('is not evaluated when already aborted', async () => {
		const reason = new Error(`stop`);
		const url = vi.fn(() => 'ws://test');

		await expect(websocket(url, { signal: AbortSignal.abort(reason) }).next()).rejects.toBe(reason);
		expect(url).not.toHaveBeenCalled();
	});
});

describe('buffering', () => {
	const maxBufferedBytes = 8;

	it('pauses the socket until half of it was consumed', async () => {
		const frames = websocket('ws://test', { WebSocket: PausableSocket, maxBufferedBytes });
		const first = frames.next();

		const socket = await firstSocket(PausableSocket);
		socket.open();
		for (const data of ['a', 'b', 'c', 'd', 'e']) {
			socket.receive(data);
		}
		expect(socket.pause).toHaveBeenCalledTimes(1);

		await first;
		await frames.next();
		expect(socket.resume).not.toHaveBeenCalled();

		await frames.next();
		expect(socket.resume).toHaveBeenCalledTimes(1);

		await frames.return();
	});

	it('resumes the socket before closing it, so that the close can be acknowledged', async () => {
		const frames = websocket('ws://test', { WebSocket: PausableSocket, maxBufferedBytes });
		const first = frames.next();

		const socket = await firstSocket(PausableSocket);
		const close = vi.spyOn(socket, 'close');
		socket.open();
		for (const data of ['a', 'b', 'c', 'd', 'e']) {
			socket.receive(data);
		}
		await first;
		await frames.return();

		expect(socket.resume).toHaveBeenCalledBefore(close);
	});

	it('accepts a frame that is larger than the limit', async () => {
		const frames = websocket('ws://test', { WebSocket: FakeSocket, maxBufferedBytes });
		const first = frames.next();

		const socket = await firstSocket(FakeSocket);
		socket.open();
		socket.receive('larger than the limit');

		await expect(first).resolves.toMatchObject({ value: 'larger than the limit' });
		expect(socket.readyState).toBe(1);

		await frames.return();
	});
});

describe('timing', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.spyOn(Math, 'random').mockReturnValue(0.5);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('backs off while connections keep failing', async () => {
		const { delays } = startFake({ backoff: { min: 1_000, max: 5_000 } });

		for (let i = 0; i < 5; i++) {
			await vi.advanceTimersByTimeAsync(0);
			latestSocket().close(1006);
			await vi.advanceTimersByTimeAsync(5_000);
		}

		expect(delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
	});

	it('starts over after a connection that lasted, even without frames', async () => {
		const { delays } = startFake();

		for (const openFor of [0, 0, 30_000, 0]) {
			await vi.advanceTimersByTimeAsync(0);
			latestSocket().open();
			await vi.advanceTimersByTimeAsync(openFor);
			latestSocket().close(1006);
			await vi.advanceTimersByTimeAsync(5_000);
		}

		expect(delays).toEqual([1_000, 2_000, 1_000, 2_000]);
	});

	it('starts over after a frame was consumed', async () => {
		const { delays, frames, first } = startFake();

		await vi.advanceTimersByTimeAsync(0);
		latestSocket().close(1006);
		await vi.advanceTimersByTimeAsync(1_000);
		latestSocket().open();
		latestSocket().receive('hello');
		await first;

		void frames.next();
		latestSocket().close(1006);
		await vi.advanceTimersByTimeAsync(0);

		expect(delays).toEqual([1_000, 1_000]);
	});

	it('does not wait after an overflow', async () => {
		const { delays, frames, first } = startFake({ maxBufferedBytes: 1 });

		await vi.advanceTimersByTimeAsync(0);
		latestSocket().open();
		latestSocket().receive('a');
		latestSocket().receive('b');
		latestSocket().receive('c');

		await expect(first).resolves.toMatchObject({ value: 'a' });
		await expect(frames.next()).resolves.toMatchObject({ value: 'b' });
		void frames.next();
		await vi.advanceTimersByTimeAsync(0);
		expect(delays).toEqual([0]);
	});

	it('gives up on a connection that does not open', async () => {
		const onInterrupt = vi.fn();
		startFake({ connectTimeout: 500, onInterrupt });

		await vi.advanceTimersByTimeAsync(499);
		expect(onInterrupt).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(onInterrupt.mock.calls[0]![0]).toMatchObject({ reason: 'timeout' });
	});

	it('evaluates the idle timeout on every wait', async () => {
		let idleTimeout = 100;
		const { delays, first, frames } = startFake({ idleTimeout: () => idleTimeout });
		const socket = await firstSocket(FakeSocket);
		socket.open();
		socket.receive('one');
		await first;

		idleTimeout = 500;
		void frames.next();
		await vi.advanceTimersByTimeAsync(499);
		expect(delays).toEqual([]);

		await vi.advanceTimersByTimeAsync(1);
		expect(delays).toEqual([0]);
	});

	it('keeps quiet connections open for as long as pings are answered', async () => {
		const { delays } = startFake({ WebSocket: PingableSocket, idleTimeout: 100, pingInterval: 60 });
		const socket = await firstSocket(PingableSocket);
		socket.ping.mockImplementation(() => socket.pong!());
		socket.open();

		await vi.advanceTimersByTimeAsync(1_000);
		expect(socket.ping).toHaveBeenCalledTimes(16);
		expect(delays).toEqual([]);

		socket.ping.mockReset();
		await vi.advanceTimersByTimeAsync(100);
		expect(delays).toEqual([0]);

		// a replaced connection isn't pinged any further
		socket.ping.mockReset();
		await vi.advanceTimersByTimeAsync(60);
		expect(socket.ping).not.toHaveBeenCalled();
	});

	it('does not count time spent by the consumer as idle', async () => {
		const onInterrupt = vi.fn();
		const { first, frames } = startFake({ idleTimeout: 100, onInterrupt });

		await vi.advanceTimersByTimeAsync(0);
		latestSocket().open();
		latestSocket().receive('slow to handle');
		await first;
		await vi.advanceTimersByTimeAsync(1_000);
		latestSocket().receive('still there');

		await expect(frames.next()).resolves.toMatchObject({ value: 'still there' });
		expect(onInterrupt).not.toHaveBeenCalled();
	});

	it('stops waiting on a server that does not acknowledge the close', async () => {
		const { first, frames } = startFake({ WebSocket: UnresponsiveSocket });

		await vi.advanceTimersByTimeAsync(0);
		const socket = latestSocket();
		assert(socket instanceof UnresponsiveSocket);
		socket.open();
		socket.receive('hello');
		await first;

		const finished = frames.return();
		await vi.advanceTimersByTimeAsync(1_000);
		await finished;
		expect(socket.terminate).toHaveBeenCalledTimes(1);
	});

	it('does not hold up an abort while waiting to reconnect', async () => {
		const controller = new AbortController();
		const reason = new Error(`stop`);
		const { first, delays } = startFake({ signal: controller.signal });

		await vi.advanceTimersByTimeAsync(0);
		latestSocket().close(1006);
		await vi.advanceTimersByTimeAsync(0);
		expect(delays).toHaveLength(1);

		controller.abort(reason);
		await expect(first).rejects.toBe(reason);
		expect(FakeSocket.instances).toHaveLength(1);
	});
});
