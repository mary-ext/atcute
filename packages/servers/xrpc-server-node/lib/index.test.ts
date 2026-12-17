import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';

import { type ComAtprotoLabelDefs, ComAtprotoLabelSubscribeLabels } from '@atcute/atproto';
import { decode, decodeFirst } from '@atcute/cbor';
import * as v from '@atcute/lexicons/validations';
import { XRPCRouter, type XRPCRouterOptions } from '@atcute/xrpc-server';

import { createRequestListener } from '@remix-run/node-fetch-server';
import { describe, expect, it } from 'vitest';
import type { WebSocket as WsWebSocket } from 'ws';

import { type NodeWebSocket, createNodeWebSocket } from './index.ts';

// #region test helpers

interface Server extends Disposable {
	instance: http.Server;
	port: number;
	url: string;
}

const getPort = (instance: http.Server): number => {
	const addr = instance.address();
	if (addr === null || typeof addr === 'string') {
		throw new Error(`server is not listening on a tcp port`);
	}

	return addr.port;
};

const createHttpServer = async (router: XRPCRouter, ws?: NodeWebSocket): Promise<Server> => {
	return new Promise((resolve) => {
		const instance = http.createServer(createRequestListener(router.fetch));

		if (ws) {
			ws.injectWebSocket(instance, router);
		}

		instance.listen(0, () => {
			const port = getPort(instance);

			resolve({
				instance: instance,
				port: port,
				url: `http://localhost:${port}`,
				[Symbol.dispose]() {
					instance.close();
					instance.closeAllConnections();
				},
			});
		});
	});
};

const decodeFrame = (buffer: Uint8Array): { header: any; body: any } => {
	const [header, remainder] = decodeFirst(buffer);
	const body = decode(remainder);

	return { header, body };
};

const UPGRADE_HEADERS = 'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n';

const sendRawAndReadUntilClose = (port: number, raw: string): Promise<string> => {
	return new Promise((resolve, reject) => {
		const socket = net.connect(port, '127.0.0.1');
		const chunks: string[] = [];

		socket.on('connect', () => {
			socket.write(raw);
		});
		socket.on('data', (chunk) => {
			chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
		});
		socket.on('close', () => {
			resolve(chunks.join(''));
		});
		socket.on('error', (err) => {
			if (chunks.length > 0) {
				resolve(chunks.join(''));
			} else {
				reject(err);
			}
		});
	});
};

const queryPing = v.query('com.example.ping', {
	params: null,
	output: null,
});

// #endregion

// #region subscription

describe('createNodeWebSocket', () => {
	it('handles subscription', async () => {
		const ws = createNodeWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		let connectionEmitted = false;
		ws.wss.once('connection', () => {
			connectionEmitted = true;
		});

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

		using server = await createHttpServer(router, ws);

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		const frames: any[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onmessage = (event) => {
				const { header, body } = decodeFrame(new Uint8Array(event.data));
				frames.push({ header, body });
			};
			client.onclose = () => {
				resolve();
			};
			client.onerror = () => {
				reject(new Error('WebSocket error'));
			};
		});

		expect(connectionEmitted).toBe(true);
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
		const ws = createNodeWebSocket();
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

		using server = await createHttpServer(router, ws);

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
		const ws = createNodeWebSocket();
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

		using server = await createHttpServer(router, ws);

		// WHATWG WebSocket fails the handshake if the server omits Sec-WebSocket-Protocol when one was offered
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
		const ws = createNodeWebSocket();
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

		using server = await createHttpServer(router, ws);

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		const sequences: number[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onclose = () => {
				resolve();
			};
			client.onerror = () => {
				reject(new Error('WebSocket error'));
			};
			client.onmessage = (event) => {
				const { body } = decodeFrame(new Uint8Array(event.data));
				sequences.push(body.seq);
			};
		});

		expect(sequences).toEqual(Array.from({ length: messageCount }, (_, index) => index));
	});

	it('stops sending when client disconnects', async () => {
		const ws = createNodeWebSocket();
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

		using server = await createHttpServer(router, ws);

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		const frames: any[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onmessage = (event) => {
				frames.push(decodeFrame(new Uint8Array(event.data)));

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

	it('forwards single and multi-value headers and query params to the router', async () => {
		const ws = createNodeWebSocket();

		let capturedRequest: Request | undefined;
		const router = new XRPCRouter({
			websocket: ws.adapter,
			middlewares: [
				(request, next) => {
					capturedRequest = request;
					return next(request);
				},
			],
		});

		const handlerRan = Promise.withResolvers<void>();
		let receivedCursor: number | undefined;
		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			// oxlint-disable-next-line require-yield
			async *handler({ params }) {
				receivedCursor = params.cursor;
				handlerRan.resolve();
			},
		});

		using server = await createHttpServer(router, ws);

		const client = net.connect(server.port, '127.0.0.1');
		const firstData = Promise.withResolvers<string>();
		client.on('connect', () => {
			client.write(
				`GET /xrpc/com.atproto.label.subscribeLabels?cursor=42 HTTP/1.1\r\n` +
					`Host: localhost\r\n` +
					`X-Single: hello\r\n` +
					`Set-Cookie: a=1\r\n` +
					`Set-Cookie: b=2\r\n` +
					`Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
					`Sec-WebSocket-Version: 13\r\n` +
					UPGRADE_HEADERS,
			);
		});
		client.once('data', (chunk) => {
			firstData.resolve(chunk.toString('utf8'));
		});
		client.on('error', () => {});

		const [response] = await Promise.all([firstData.promise, handlerRan.promise]);
		client.destroy();

		expect(response).toContain('HTTP/1.1 101 Switching Protocols');
		expect(receivedCursor).toBe(42);
		expect(capturedRequest?.headers.get('x-single')).toBe('hello');
		expect(capturedRequest?.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
	});

	it('writes HTTP error response when upgrade is rejected by the router', async () => {
		const ws = createNodeWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {},
		});

		using server = await createHttpServer(router, ws);

		{
			const response = await sendRawAndReadUntilClose(
				server.port,
				`GET /xrpc/com.example.unknown HTTP/1.1\r\nHost: localhost\r\n${UPGRADE_HEADERS}`,
			);
			expect(response).toMatch(/^HTTP\/1\.1 404 /);
		}

		{
			const response = await sendRawAndReadUntilClose(
				server.port,
				`GET /xrpc/com.atproto.label.subscribeLabels?cursor=invalid HTTP/1.1\r\nHost: localhost\r\n${UPGRADE_HEADERS}`,
			);
			expect(response).toMatch(/^HTTP\/1\.1 400 /);
			expect(response.toLowerCase()).toContain('content-type: application/json');
		}
	});

	it('rejects subscription requests outside the upgrade listener context', async () => {
		const ws = createNodeWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {},
		});

		// plain HTTP request over the server
		{
			using server = await createHttpServer(router, ws);

			const response = await fetch(`${server.url}/xrpc/com.atproto.label.subscribeLabels`);
			expect(response.status).toBe(400);
		}

		// direct router.fetch with upgrade headers (no AsyncLocalStorage context)
		{
			const request = new Request('http://localhost/xrpc/com.atproto.label.subscribeLabels', {
				headers: {
					connection: 'upgrade',
					upgrade: 'websocket',
				},
			});
			const response = await router.fetch(request);
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: 'InvalidRequest',
				message: 'WebSocket upgrade failed',
			});
		}
	});

	it('does not interfere with non-xrpc upgrade requests', async () => {
		const ws = createNodeWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {},
		});

		using server = await createHttpServer(router, ws);

		let coexistingHandlerSawRequest = false;
		server.instance.on('upgrade', (request, socket) => {
			if (request.url?.startsWith('/xrpc/')) {
				return;
			}

			// pretend to be vite hmr / adonis ws / etc. — handle the upgrade ourselves
			coexistingHandlerSawRequest = true;
			socket.destroy();
		});

		const client = new WebSocket(`ws://localhost:${server.port}/some-other-path`);
		await new Promise<void>((resolve) => {
			client.onerror = () => resolve();
			client.onclose = () => resolve();
		});

		expect(coexistingHandlerSawRequest).toBe(true);
	});

	it('allows callers to wrap the listener returned by createUpgradeListener', async () => {
		const ws = createNodeWebSocket();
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

		const listener = ws.createUpgradeListener(router);
		let wrappedCount = 0;

		using server = await createHttpServer(router);
		server.instance.on('upgrade', (request, socket, head) => {
			if (!request.url?.startsWith('/xrpc/')) {
				return;
			}

			wrappedCount++;
			void listener(request, socket, head);
		});

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		await new Promise<void>((resolve, reject) => {
			client.onmessage = () => resolve();
			client.onerror = () => reject(new Error('WebSocket error'));
		});

		client.close();

		expect(wrappedCount).toBe(1);
	});

	it('pauses on highWaterMark in drain() and resumes once bufferedAmount drops below lowWaterMark', async () => {
		const ws = createNodeWebSocket({ highWaterMark: 100, lowWaterMark: 20 });
		const router = new XRPCRouter({ websocket: ws.adapter });

		let buffered = 200;
		ws.wss.once('connection', (socket) => {
			Object.defineProperty(socket, 'bufferedAmount', {
				get: () => buffered,
				configurable: true,
			});
		});

		let yieldedCount = 0;
		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				yieldedCount++;
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 0 };
				yieldedCount++;
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 1 };
			},
		});

		using server = await createHttpServer(router, ws);

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		const sequences: number[] = [];
		await new Promise<void>((resolve, reject) => {
			client.onmessage = (event) => {
				const { body } = decodeFrame(new Uint8Array(event.data));
				sequences.push(body.seq);

				if (body.seq === 0) {
					// generator should be blocked inside drain(), not yet yielded frame 1
					expect(yieldedCount).toBe(1);
					buffered = 10;
				}
			};
			client.onclose = () => resolve();
			client.onerror = () => reject(new Error('WebSocket error'));
		});

		expect(sequences).toEqual([0, 1]);
	});

	it('unblocks drain() when client disconnects while backpressured', async () => {
		const ws = createNodeWebSocket({ highWaterMark: 100, lowWaterMark: 20 });
		const router = new XRPCRouter({ websocket: ws.adapter });

		ws.wss.once('connection', (socket) => {
			Object.defineProperty(socket, 'bufferedAmount', {
				get: () => 200,
				configurable: true,
			});
		});

		const handlerDone = Promise.withResolvers<void>();
		let yieldedSecond = false;

		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler() {
				try {
					yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 0 };
					yieldedSecond = true;
					yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 1 };
				} finally {
					handlerDone.resolve();
				}
			},
		});

		using server = await createHttpServer(router, ws);

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		await new Promise<void>((resolve, reject) => {
			client.onmessage = () => {
				client.close();
				resolve();
			};
			client.onerror = () => reject(new Error('WebSocket error'));
		});

		await handlerDone.promise;
		expect(yieldedSecond).toBe(false);
	});

	it('aborts signal when server WebSocket emits an error', async () => {
		const ws = createNodeWebSocket();
		const router = new XRPCRouter({ websocket: ws.adapter });

		const socketReady = Promise.withResolvers<WsWebSocket>();
		ws.wss.once('connection', (socket) => {
			socketReady.resolve(socket);
		});

		const aborted = Promise.withResolvers<unknown>();
		router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
			async *handler({ signal }) {
				yield { $type: 'com.atproto.label.subscribeLabels#labels', labels: [], seq: 0 };

				await new Promise<void>((resolve) => {
					signal.addEventListener(
						'abort',
						() => {
							aborted.resolve(signal.reason);
							resolve();
						},
						{ once: true },
					);
				});
			},
		});

		using server = await createHttpServer(router, ws);

		const client = new WebSocket(`ws://localhost:${server.port}/xrpc/com.atproto.label.subscribeLabels`);
		client.binaryType = 'arraybuffer';

		await new Promise<void>((resolve) => {
			client.onmessage = () => resolve();
		});

		const serverSocket = await socketReady.promise;
		const boom = new Error('socket boom');
		serverSocket.emit('error', boom);

		expect(await aborted.promise).toBe(boom);
		client.close();
	});
});

// #endregion

// #region upgrade errors

// unhandled errors fail the test worker; a follow-up query checks that the server still responds.

interface HostileTarget extends Server {
	nextUpgrade: Promise<{ socket: Duplex; done: Promise<void> }>;
}

const createHostileTarget = async (options?: XRPCRouterOptions): Promise<HostileTarget> => {
	const ws = createNodeWebSocket();
	const router = new XRPCRouter({ ...options, websocket: ws.adapter });

	router.addQuery(queryPing, {
		async handler() {},
	});
	router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, {
		async *handler() {},
	});

	const server = await createHttpServer(router);
	const listener = ws.createUpgradeListener(router);
	const upgrade = Promise.withResolvers<{ socket: Duplex; done: Promise<void> }>();

	server.instance.on('upgrade', (request, socket, head) => {
		const done = listener(request, socket, head);
		upgrade.resolve({ socket, done });
	});

	return {
		...server,
		nextUpgrade: upgrade.promise,
	};
};

const sendAndWaitForClose = (port: number, raw: string): Promise<void> => {
	return new Promise((resolve) => {
		const socket = net.connect(port, '127.0.0.1');

		socket.on('connect', () => {
			socket.write(raw);
		});
		socket.on('close', () => resolve());
		socket.on('error', () => resolve());
	});
};

describe('upgrade listener (hostile input)', () => {
	it('survives a malformed Host header', async () => {
		using server = await createHostileTarget();

		const closed = sendAndWaitForClose(
			server.port,
			`GET /xrpc/x.y.z HTTP/1.1\r\nHost: [\r\n${UPGRADE_HEADERS}`,
		);
		const { done } = await server.nextUpgrade;
		await Promise.all([done, closed]);

		const response = await fetch(`${server.url}/xrpc/com.example.ping`);
		expect(response.status).toBe(200);
	});

	it('survives an out-of-range Host port', async () => {
		using server = await createHostileTarget();

		const closed = sendAndWaitForClose(
			server.port,
			`GET /xrpc/x.y.z HTTP/1.1\r\nHost: localhost:99999999\r\n${UPGRADE_HEADERS}`,
		);
		const { done } = await server.nextUpgrade;
		await Promise.all([done, closed]);

		const response = await fetch(`${server.url}/xrpc/com.example.ping`);
		expect(response.status).toBe(200);
	});

	it('survives a forbidden request method', async () => {
		using server = await createHostileTarget();

		const closed = sendAndWaitForClose(
			server.port,
			`TRACE /xrpc/x.y.z HTTP/1.1\r\nHost: localhost\r\n${UPGRADE_HEADERS}`,
		);
		const { done } = await server.nextUpgrade;
		await Promise.all([done, closed]);

		const response = await fetch(`${server.url}/xrpc/com.example.ping`);
		expect(response.status).toBe(200);
	});

	it('survives a peer reset on the response-only branch', async () => {
		const enteredNotFound = Promise.withResolvers<void>();
		const releaseNotFound = Promise.withResolvers<void>();

		using server = await createHostileTarget({
			async handleNotFound() {
				enteredNotFound.resolve();
				await releaseNotFound.promise;
				return new Response('Not Found', { status: 404 });
			},
		});

		const client = net.connect(server.port, '127.0.0.1');
		client.on('connect', () => {
			client.write(`GET /xrpc/x.y.z HTTP/1.1\r\nHost: localhost\r\n${UPGRADE_HEADERS}`);
		});
		client.on('error', () => {});

		const { socket: serverSocket, done } = await server.nextUpgrade;
		await enteredNotFound.promise;

		const serverClosed = new Promise<void>((resolve) => {
			serverSocket.once('close', () => resolve());
		});

		// reset while the router is still computing the HTTP response
		client.resetAndDestroy();
		await serverClosed;

		releaseNotFound.resolve();
		await done;

		const response = await fetch(`${server.url}/xrpc/com.example.ping`);
		expect(response.status).toBe(200);
	});

	it('survives a peer reset on the non-xrpc early-return branch', async () => {
		using server = await createHostileTarget();

		const client = net.connect(server.port, '127.0.0.1');
		client.on('connect', () => {
			client.write(`GET /some/other/path HTTP/1.1\r\nHost: localhost\r\n${UPGRADE_HEADERS}`);
		});
		client.on('error', () => {});

		const { socket: serverSocket, done } = await server.nextUpgrade;
		await done;

		const serverClosed = new Promise<void>((resolve) => {
			serverSocket.once('close', () => resolve());
		});

		client.resetAndDestroy();
		await serverClosed;

		const response = await fetch(`${server.url}/xrpc/com.example.ping`);
		expect(response.status).toBe(200);
	});
});

// #endregion
