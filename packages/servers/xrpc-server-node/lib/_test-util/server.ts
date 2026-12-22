import { once } from 'node:events';
import * as http from 'node:http';

import { ComAtprotoLabelSubscribeLabels } from '@atcute/atproto';
import { decode, decodeFirst } from '@atcute/cbor';
import { type SubscriptionHandler, XRPCRouter, type XRPCRouterOptions } from '@atcute/xrpc-server';

import { createRequestListener } from '@remix-run/node-fetch-server';

import { type CreateNodeWebSocketOptions, type NodeWebSocket, createNodeWebSocket } from '../index.ts';

type Handler = SubscriptionHandler<typeof ComAtprotoLabelSubscribeLabels.mainSchema>;

/** path of the subscription */
export const PATH = '/xrpc/com.atproto.label.subscribeLabels';

export interface TestServer extends AsyncDisposable {
	ws: NodeWebSocket;
	router: XRPCRouter;
	instance: http.Server;
	port: number;
	/** connects to the subscription */
	connect(protocols?: string[]): TestClient;
}

export interface TestClient {
	socket: WebSocket;
	/** resolves when the connection opens, rejects if it fails to */
	opened: Promise<void>;
	/** resolves with everything received once the connection closes */
	closed: Promise<unknown[]>;
	/** resolves with the next message, decoded if it's binary */
	receive(): Promise<unknown>;
}

/** creates a labels message carrying nothing but its sequence number */
export const labels = (seq: number) => ({
	$type: 'com.atproto.label.subscribeLabels#labels' as const,
	labels: [],
	seq,
});

/** what a client receives for `labels(seq)` */
export const labelsFrame = (seq: number) => ({ header: { op: 1, t: '#labels' }, body: { labels: [], seq } });

const decodeMessage = (data: unknown): unknown => {
	if (!(data instanceof ArrayBuffer)) {
		return data;
	}

	const [header, remainder] = decodeFirst(new Uint8Array(data));
	return { header, body: decode(remainder) };
};

const connect = (url: string, protocols?: string[]): TestClient => {
	const socket = new WebSocket(url, protocols);
	socket.binaryType = 'arraybuffer';

	const opened = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<unknown[]>();
	// tests rarely look at both
	opened.promise.catch(() => {});

	const received: unknown[] = [];
	const unread: unknown[] = [];
	const waiting: ((message: unknown) => void)[] = [];

	socket.onopen = () => opened.resolve();
	socket.onerror = () => opened.reject(new Error(`websocket error`));
	socket.onclose = () => closed.resolve(received);
	socket.onmessage = ({ data }) => {
		const message = decodeMessage(data);
		received.push(message);
		(waiting.shift() ?? ((value) => unread.push(value)))(message);
	};

	return {
		socket,
		opened: opened.promise,
		closed: closed.promise,
		async receive() {
			return unread.shift() ?? new Promise((resolve) => waiting.push(resolve));
		},
	};
};

/**
 * starts a server on a free port, with a single subscription
 *
 * @param handler handles the subscription
 * @param options router and adapter options. set `inject` to false to not attach the adapter
 * @returns the server, to be disposed at the end of the test
 */
export const startServer = async (
	handler: Handler,
	{
		inject = true,
		router: routerOptions,
		ws: wsOptions,
	}: {
		inject?: boolean;
		router?: XRPCRouterOptions;
		ws?: CreateNodeWebSocketOptions;
	} = {},
): Promise<TestServer> => {
	const ws = createNodeWebSocket(wsOptions);
	const router = new XRPCRouter({ ...routerOptions, websocket: ws.adapter });
	router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, { handler });

	const instance = http.createServer(createRequestListener(router.fetch));
	if (inject) {
		ws.injectWebSocket(instance, router);
	}

	instance.listen(0, '127.0.0.1');
	await once(instance, 'listening');

	const address = instance.address();
	if (typeof address === 'string' || address === null) {
		throw new Error(`unexpected server address`);
	}

	return {
		ws,
		router,
		instance,
		port: address.port,
		connect: (protocols) => connect(`ws://127.0.0.1:${address.port}${PATH}`, protocols),
		async [Symbol.asyncDispose]() {
			for (const client of ws.wss.clients) {
				client.terminate();
			}

			instance.close();
			instance.closeAllConnections();
		},
	};
};
