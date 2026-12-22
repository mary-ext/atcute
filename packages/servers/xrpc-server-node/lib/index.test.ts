import { once } from 'node:events';

import { describe, expect, it } from 'vitest';
import type { WebSocket as WsWebSocket } from 'ws';

import { labels, labelsFrame, startServer } from './_test-util/server.ts';

const waitForAbort = (signal: AbortSignal): Promise<void> => {
	return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
};

describe('subscriptions', () => {
	it('delivers everything the handler yields before closing', async () => {
		await using server = await startServer(async function* () {
			for (let seq = 0; seq < 512; seq++) {
				yield labels(seq);
			}
		});

		const { closed } = server.connect();
		await expect(closed).resolves.toEqual(Array.from({ length: 512 }, (_, seq) => labelsFrame(seq)));
	});

	it('echoes the negotiated subprotocol', async () => {
		await using server = await startServer(async function* () {
			yield labels(1);
		});

		const { socket, closed } = server.connect(['acme.unknown.proto', 'xrpc.v1.json']);

		await expect(closed).resolves.toEqual([JSON.stringify({ $type: 'message', payload: labels(1) })]);
		expect(socket.protocol).toBe('xrpc.v1.json');
	});

	it('does not echo unknown subprotocols', async () => {
		await using server = await startServer(async function* () {});

		// clients have to fail the handshake when none of what they offered is selected
		await expect(server.connect(['acme.unknown.proto']).opened).rejects.toThrow();
	});

	it('aborts the handler when the client disconnects', async () => {
		const stopped = Promise.withResolvers<unknown>();
		await using server = await startServer(async function* ({ signal }) {
			yield labels(0);
			await waitForAbort(signal);
			stopped.resolve(signal.reason);
		});

		const client = server.connect();
		await client.receive();
		client.socket.close(4000);

		await expect(stopped.promise).resolves.toEqual(new Error('WebSocket connection closed with code 4000'));
	});

	it('aborts the handler when the socket fails', async () => {
		const stopped = Promise.withResolvers<unknown>();
		await using server = await startServer(async function* ({ signal }) {
			yield labels(0);
			await waitForAbort(signal);
			stopped.resolve(signal.reason);
		});

		const connected = once(server.ws.wss, 'connection');
		await server.connect().receive();

		const socket: WsWebSocket = (await connected)[0];
		const error = new Error('socket boom');
		socket.emit('error', error);

		await expect(stopped.promise).resolves.toBe(error);
	});
});

/** starts a server where each connection reports these amounts as buffered, the last one forever */
const startBuffered = async (amounts: number[], onYield: (seq: number, reads: number[]) => void) => {
	const reads: number[] = [];
	const stopped = Promise.withResolvers<void>();

	const server = await startServer(
		async function* () {
			try {
				for (let seq = 0; seq < 2; seq++) {
					onYield(seq, [...reads]);
					yield labels(seq);
				}
			} finally {
				stopped.resolve();
			}
		},
		{ ws: { highWaterMark: 100, lowWaterMark: 20 } },
	);

	server.ws.wss.on('connection', (socket) => {
		Object.defineProperty(socket, 'bufferedAmount', {
			get() {
				const amount = amounts[Math.min(reads.length, amounts.length - 1)]!;
				reads.push(amount);
				return amount;
			},
		});
	});

	return { server, stopped: stopped.promise };
};

describe('backpressure', () => {
	it('pauses past the high water mark, until below the low water mark', async () => {
		let readsBeforeResuming: number[] = [];
		const { server, stopped } = await startBuffered([200, 200, 50, 10], (seq, reads) => {
			if (seq === 1) {
				readsBeforeResuming = reads;
			}
		});
		await using _server = server;

		await expect(server.connect().closed).resolves.toEqual([labelsFrame(0), labelsFrame(1)]);
		await stopped;

		expect(readsBeforeResuming).toEqual([200, 200, 50, 10]);
	});

	it('does not pause at or below the high water mark', async () => {
		let readsBeforeResuming: number[] = [];
		const { server } = await startBuffered([100], (_seq, reads) => {
			readsBeforeResuming = reads;
		});
		await using _server = server;

		await server.connect().closed;
		expect(readsBeforeResuming).toEqual([100]);
	});

	it('stops waiting when the client disconnects', async () => {
		const yielded: number[] = [];
		const { server, stopped } = await startBuffered([200], (seq) => yielded.push(seq));
		await using _server = server;

		const client = server.connect();
		await client.receive();
		client.socket.close();

		await stopped;
		expect(yielded).toEqual([0]);
	});
});
