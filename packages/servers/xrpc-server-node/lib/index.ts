import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, Server } from 'node:http';
import type { Http2SecureServer, Http2Server } from 'node:http2';
import type { Duplex } from 'node:stream';

import type { WebSocketAdapter, WebSocketConnection, XRPCRouter } from '@atcute/xrpc-server';

import { WebSocketServer } from 'ws';

type Promisable<T> = T | Promise<T>;

export interface NodeWebSocket {
	adapter: WebSocketAdapter;
	wss: WebSocketServer;
	/**
	 * builds the `'upgrade'` listener without attaching it to a server. useful when other handlers (e.g. Vite
	 * HMR) share the same server and need to filter by path, or when callers need to wrap the listener (e.g.
	 * running it inside an `AsyncLocalStorage.run`).
	 *
	 * @param router router that resolves the incoming request
	 * @returns listener compatible with `server.on('upgrade', ...)`
	 */
	createUpgradeListener(
		router: XRPCRouter,
	): (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;
	injectWebSocket(server: Server | Http2Server | Http2SecureServer, router: XRPCRouter): void;
}

export interface CreateNodeWebSocketOptions {
	/** backpressure high water mark in bytes; defaults to 250 KB. */
	highWaterMark?: number;
	/** backpressure low water mark in bytes; defaults to 50 KB. */
	lowWaterMark?: number;
}

interface WebSocketHandlerContext {
	handler: ((ws: WebSocketConnection) => Promisable<void>) | null;
	protocol: string | undefined;
}

export const createNodeWebSocket = ({
	highWaterMark = 250_000,
	lowWaterMark = 50_000,
}: CreateNodeWebSocketOptions = {}): NodeWebSocket => {
	const context = new AsyncLocalStorage<WebSocketHandlerContext>();
	const negotiatedProtocols = new WeakMap<IncomingMessage, string>();
	const wss = new WebSocketServer({
		noServer: true,
		// echo only the subprotocol the router negotiated for this request
		handleProtocols(_protocols, request) {
			const protocol = negotiatedProtocols.get(request);
			negotiatedProtocols.delete(request);
			return protocol ?? false;
		},
	});

	const createUpgradeListener = (
		router: XRPCRouter,
	): ((request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>) => {
		return async (request, socket, head) => {
			// Node removes its socket error handler before emitting 'upgrade'. handle errors even
			// for non-XRPC paths, since an unhandled socket error would crash the process.
			socket.on('error', () => {
				socket.destroy();
			});

			// leave non-XRPC upgrades to other listeners on the server.
			if (!request.url?.startsWith('/xrpc/')) {
				return;
			}

			try {
				const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
				const headers = new Headers();

				for (const [key, value] of Object.entries(request.headers)) {
					if (value !== undefined) {
						if (Array.isArray(value)) {
							for (const v of value) {
								headers.append(key, v);
							}
						} else {
							headers.set(key, value);
						}
					}
				}

				const ctx: WebSocketHandlerContext = {
					handler: null,
					protocol: undefined,
				};

				const response = await context.run(ctx, async (): Promise<Response> => {
					const webRequest = new Request(url, { method: request.method, headers });
					const response = await router.fetch(webRequest);

					return response;
				});

				if (ctx.handler) {
					const handler = ctx.handler;

					if (ctx.protocol !== undefined) {
						negotiatedProtocols.set(request, ctx.protocol);
					}

					wss.handleUpgrade(request, socket, head, (ws) => {
						wss.emit('connection', ws, request);

						const controller = new AbortController();
						const signal = controller.signal;
						const waitForDrain = async (): Promise<void> => {
							while (!signal.aborted && ws.readyState === 1 && ws.bufferedAmount > lowWaterMark) {
								await sleep(10, signal);
							}
						};
						const connection: WebSocketConnection = {
							signal: signal,
							send(data) {
								ws.send(data);
							},
							drain() {
								if (ws.bufferedAmount <= highWaterMark) {
									return;
								}

								return waitForDrain();
							},
							close(code, reason) {
								ws.close(code, reason);
							},
						};

						ws.onclose = (ev) => {
							controller.abort(new Error(`WebSocket connection closed with code ${ev.code}`));
						};
						ws.onerror = (ev) => {
							controller.abort(ev.error);
						};

						void handler(connection);
					});
				} else {
					const body = new Uint8Array(await response.arrayBuffer());

					socket.write(
						`HTTP/1.1 ${response.status} ${response.statusText}\r\n` +
							Array.from(response.headers.entries())
								.map(([k, v]) => `${k}: ${v}`)
								.join('\r\n') +
							'\r\n\r\n',
					);
					socket.end(body);
				}
			} catch {
				// event emitters do not await async listeners; keep parsing and routing failures
				// from becoming unhandled rejections.
				socket.destroy();
			}
		};
	};

	return {
		wss,
		adapter: {
			async upgrade(_request, handler, options) {
				const ctx = context.getStore();
				if (!ctx) {
					return undefined;
				}

				ctx.handler = handler;
				ctx.protocol = options?.protocol;
				return new Response(null);
			},
		},
		createUpgradeListener,
		injectWebSocket(server, router) {
			// oxlint-disable-next-line typescript/no-misused-promises -- listener catches its own errors
			server.on('upgrade', createUpgradeListener(router));
		},
	};
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> => {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', onAbort);
			resolve();
		}, ms);

		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};

		signal.addEventListener('abort', onAbort, { once: true });
	});
};
