import { describe, expect, it } from 'bun:test';

import { type ComAtprotoLabelDefs, ComAtprotoLabelSubscribeLabels } from '@atcute/atproto';
import { decode, decodeFirst } from '@atcute/cbor';
import { XRPCRouter } from '@atcute/xrpc-server';

import { createBunWebSocket } from './index.ts';

const decodeFrame = (buffer: Uint8Array): { header: any; body: any } => {
	const [header, remainder] = decodeFirst(buffer);
	const body = decode(remainder);

	return { header, body };
};

const toUint8Array = (data: unknown): Uint8Array => {
	if (data instanceof Uint8Array) {
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data);
	}

	throw new Error(`expected binary WebSocket frame`);
};

describe('createBunWebSocket', () => {
	it('handles subscription', async () => {
		const ws = createBunWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		const labels: ComAtprotoLabelDefs.Label[] = [
			{
				uri: 'at://did:plc:test/app.bsky.feed.post/123',
				src: 'did:web:example.com',
				val: 'spam',
				cts: '2024-01-01T00:00:00Z',
			},
		];

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				yield {
					$type: 'com.atproto.label.subscribeLabels#labels',
					labels: labels,
					seq: 1,
				};
			},
		});

		using server = Bun.serve({
			...ws.wrap(router),
			port: 0,
		});

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);

		const frames: any[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onmessage = (event) => {
				frames.push(decodeFrame(toUint8Array(event.data)));
			};
			client.onclose = () => {
				resolve();
			};
			client.onerror = () => {
				reject(new Error('WebSocket error'));
			};
		});

		expect(frames).toEqual([
			{
				header: { op: 1, t: '#labels' },
				body: {
					seq: 1,
					labels: [
						{
							cts: '2024-01-01T00:00:00Z',
							src: 'did:web:example.com',
							uri: 'at://did:plc:test/app.bsky.feed.post/123',
							val: 'spam',
						},
					],
				},
			},
		]);
	});

	it('negotiates and echoes xrpc.v1.json subprotocol with text frames', async () => {
		const ws = createBunWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				yield {
					$type: 'com.atproto.label.subscribeLabels#labels',
					labels: [],
					seq: 1,
				};
			},
		});

		using server = Bun.serve({
			...ws.wrap(router),
			port: 0,
		});

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`, [
			'xrpc.v1.json',
		]);

		const frames: unknown[] = [];
		let selectedProtocol = '';

		await new Promise<void>((resolve, reject) => {
			client.onopen = () => {
				selectedProtocol = client.protocol;
			};
			client.onmessage = (event) => {
				frames.push(event.data);
			};
			client.onclose = () => {
				resolve();
			};
			client.onerror = () => {
				reject(new Error('WebSocket error'));
			};
		});

		expect(selectedProtocol).toBe('xrpc.v1.json');
		expect(frames).toEqual([
			JSON.stringify({
				$type: 'message',
				payload: {
					$type: 'com.atproto.label.subscribeLabels#labels',
					labels: [],
					seq: 1,
				},
			}),
		]);
	});

	it('does not echo unrecognized subprotocols', async () => {
		const ws = createBunWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				yield {
					$type: 'com.atproto.label.subscribeLabels#labels',
					labels: [],
					seq: 1,
				};
			},
		});

		using server = Bun.serve({
			...ws.wrap(router),
			port: 0,
		});

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`, [
			'acme.unknown.proto',
		]);

		let opened = false;
		let errored = false;

		await new Promise<void>((resolve) => {
			client.onopen = () => {
				opened = true;
			};
			client.onerror = () => {
				errored = true;
			};
			client.onclose = () => {
				resolve();
			};
		});

		expect(opened).toBe(false);
		expect(errored).toBe(true);
	});

	it('flushes synchronous subscription output before closing', async () => {
		const messageCount = 512;
		const ws = createBunWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				for (let seq = 0; seq < messageCount; seq++) {
					yield {
						$type: 'com.atproto.label.subscribeLabels#labels',
						labels: [],
						seq: seq,
					};
				}
			},
		});

		using server = Bun.serve({
			...ws.wrap(router),
			port: 0,
		});

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);

		const sequences: number[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onmessage = (event) => {
				const { body } = decodeFrame(toUint8Array(event.data));
				sequences.push(body.seq);
			};
			client.onclose = () => {
				resolve();
			};
			client.onerror = () => {
				reject(new Error('WebSocket error'));
			};
		});

		expect(sequences).toEqual(Array.from({ length: messageCount }, (_, index) => index));
	});

	it('stops sending when client disconnects', async () => {
		const ws = createBunWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		const handlerDone = Promise.withResolvers<void>();
		let wasAborted = false;

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler({ signal }) {
				try {
					yield {
						$type: 'com.atproto.label.subscribeLabels#labels',
						seq: 0,
						labels: [],
					};
					yield {
						$type: 'com.atproto.label.subscribeLabels#labels',
						seq: 1,
						labels: [],
					};

					await new Promise<void>((resolve) => {
						if (signal.aborted) {
							resolve();
						} else {
							signal.addEventListener('abort', () => resolve(), { once: true });
						}
					});
				} finally {
					wasAborted = signal.aborted;
					handlerDone.resolve();
				}
			},
		});

		using server = Bun.serve({
			...ws.wrap(router),
			port: 0,
		});

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);

		const frames: any[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onmessage = (event) => {
				frames.push(decodeFrame(toUint8Array(event.data)));

				if (frames.length === 2) {
					client.close();
					resolve();
				}
			};
			client.onerror = () => {
				reject(new Error('WebSocket error'));
			};
		});

		await handlerDone.promise;

		expect(wasAborted).toBe(true);
		expect(frames).toEqual([
			{ header: { op: 1, t: '#labels' }, body: { labels: [], seq: 0 } },
			{ header: { op: 1, t: '#labels' }, body: { labels: [], seq: 1 } },
		]);
	});

	it('routes normal HTTP requests and rejects non-upgrade subscription requests', async () => {
		const ws = createBunWebSocket();
		const router = new XRPCRouter({
			websocket: ws.adapter,
			handleHealthCheck: () => Response.json({ status: 'ok' }),
		});

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {},
		});

		using server = Bun.serve({
			...ws.wrap(router),
			port: 0,
		});

		{
			const response = await fetch(`http://localhost:${server.port}/xrpc/_health`);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ status: 'ok' });
		}

		{
			const response = await fetch(`http://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
			expect(response.status).toBe(400);
		}
	});

	it('throws when adapter.upgrade is called before wrap().fetch sets server', async () => {
		const ws = createBunWebSocket();

		let caught: unknown;
		try {
			await ws.adapter.upgrade(new Request('http://localhost/xrpc/com.example.sub'), () => {});
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(Error);
		if (caught instanceof Error) {
			expect(caught.message).toBe('server not defined yet');
		}
	});

	it('returns 400 when server.upgrade fails', async () => {
		const ws = createBunWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {},
		});

		const wrapped = ws.wrap(router);
		const fakeServer = createMockServer<Parameters<typeof wrapped.fetch>[1]>(() => false);

		const response = await wrapped.fetch(
			new Request('http://localhost/xrpc/com.atproto.label.subscribeLabels', {
				headers: {
					connection: 'upgrade',
					upgrade: 'websocket',
				},
			}),
			fakeServer,
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: 'InvalidRequest',
			message: 'WebSocket upgrade failed',
		});
	});

	it('pauses on highWaterMark in drain() and resumes once bufferedAmount drops below lowWaterMark', async () => {
		const ws = createBunWebSocket({ highWaterMark: 100, lowWaterMark: 20 });
		const router = new XRPCRouter({ websocket: ws.adapter });

		let yieldedCount = 0;
		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				yieldedCount++;
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 0 };
				yieldedCount++;
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 1 };
			},
		});

		const wrapped = ws.wrap(router);
		let upgradedData: unknown;
		const fakeServer = createMockServer<Parameters<typeof wrapped.fetch>[1]>((_req, opts) => {
			upgradedData = opts?.data;
			return true;
		});

		await wrapped.fetch(
			new Request('http://localhost/xrpc/com.atproto.label.subscribeLabels', {
				headers: { connection: 'upgrade', upgrade: 'websocket' },
			}),
			fakeServer,
		);

		let buffered = 200;
		const sent: Uint8Array[] = [];
		const firstFrameSent = Promise.withResolvers<void>();
		let closedCode: number | undefined;

		const fakeWs = createMockWebSocket<Parameters<NonNullable<typeof wrapped.websocket.open>>[0]>({
			data: upgradedData,
			readyState: 1,
			sendBinary(data) {
				sent.push(data);
				if (sent.length === 1) {
					firstFrameSent.resolve();
				}
			},
			getBufferedAmount() {
				return buffered;
			},
			close(code) {
				closedCode = code;
			},
		});

		const openPromise = wrapped.websocket.open!(fakeWs);

		await firstFrameSent.promise;
		// generator should be paused inside drain() after yielding frame 0
		expect(yieldedCount).toBe(1);

		buffered = 10;
		await openPromise;

		expect(sent.map((frame) => decodeFrame(frame).body.seq)).toEqual([0, 1]);
		expect(closedCode).toBe(1000);
	});

	it('unblocks drain() when client disconnects while backpressured', async () => {
		const ws = createBunWebSocket({ highWaterMark: 100, lowWaterMark: 20 });
		const router = new XRPCRouter({ websocket: ws.adapter });

		let yieldedSecond = false;
		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 0 };
				yieldedSecond = true;
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 1 };
			},
		});

		const wrapped = ws.wrap(router);
		let upgradedData: unknown;
		const fakeServer = createMockServer<Parameters<typeof wrapped.fetch>[1]>((_req, opts) => {
			upgradedData = opts?.data;
			return true;
		});

		await wrapped.fetch(
			new Request('http://localhost/xrpc/com.atproto.label.subscribeLabels', {
				headers: { connection: 'upgrade', upgrade: 'websocket' },
			}),
			fakeServer,
		);

		const firstFrameSent = Promise.withResolvers<void>();
		const fakeWs = createMockWebSocket<Parameters<NonNullable<typeof wrapped.websocket.open>>[0]>({
			data: upgradedData,
			readyState: 1,
			sendBinary() {
				firstFrameSent.resolve();
			},
			getBufferedAmount() {
				return 200;
			},
			close() {},
		});

		const openPromise = wrapped.websocket.open!(fakeWs);

		await firstFrameSent.promise;
		await wrapped.websocket.close!(fakeWs, 1000, '');

		await openPromise;
		expect(yieldedSecond).toBe(false);
	});
});

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- adapts a partial mock to Bun's Server type
const createMockServer = <TServer>(upgrade: (req: Request, opts?: { data: unknown }) => boolean): TServer => {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial mock of Bun.Server
	return { upgrade } as unknown as TServer;
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- adapts a partial mock to Bun's ServerWebSocket type
const createMockWebSocket = <TWebSocket>(mock: {
	data: unknown;
	readyState: number;
	sendBinary(data: Uint8Array): void;
	getBufferedAmount(): number;
	close(code?: number, reason?: string): void;
}): TWebSocket => {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial mock of Bun.ServerWebSocket
	return mock as unknown as TWebSocket;
};
