import { once } from 'node:events';

import { type ServerOptions, type WebSocket, WebSocketServer } from 'ws';

/** a connection accepted by the test server */
export interface Connection {
	socket: WebSocket;
	/** url requested by the client */
	url: URL;
	/** headers of the upgrade request */
	headers: NodeJS.Dict<string | string[]>;
	/** resolves once the client is gone */
	closed: Promise<void>;
	/** receives the next message, as text */
	receive(): Promise<string>;
}

/** WebSocket server which hands out its connections in the order they come in */
export interface TestServer extends AsyncDisposable {
	url: string;
	accept: () => Promise<Connection>;
}

/** reconnect without making the test wait */
export const FAST_RECONNECT = { minReconnectionDelay: 1, maxReconnectionDelay: 1, minUptime: 1 };

/**
 * starts a WebSocket server on a free port
 *
 * @param options server options
 * @returns the server, to be disposed at the end of the test
 */
export const startServer = async (options?: Omit<ServerOptions, 'port'>): Promise<TestServer> => {
	const server = new WebSocketServer({ ...options, port: 0, host: '127.0.0.1' });
	await once(server, 'listening');

	const address = server.address();
	if (typeof address === 'string' || address === null) {
		throw new Error(`unexpected ws address`);
	}

	const url = `ws://127.0.0.1:${address.port}`;
	const pending: Connection[] = [];
	const waiting: ((connection: Connection) => void)[] = [];

	server.on('connection', (socket, request) => {
		const messages: string[] = [];
		const receivers: ((message: string) => void)[] = [];

		// oxlint-disable-next-line typescript/no-base-to-string -- buffers stringify to their text
		socket.on('message', (data) => (receivers.shift() ?? ((text) => messages.push(text)))(data.toString()));

		const connection: Connection = {
			socket,
			url: new URL(request.url!, url),
			headers: request.headers,
			closed: new Promise((resolve) => socket.on('close', () => resolve())),
			async receive() {
				return messages.shift() ?? new Promise((resolve) => receivers.push(resolve));
			},
		};

		const resolve = waiting.shift();
		if (resolve !== undefined) {
			resolve(connection);
		} else {
			pending.push(connection);
		}
	});

	return {
		url,
		accept: async () => pending.shift() ?? new Promise((resolve) => waiting.push(resolve)),
		async [Symbol.asyncDispose]() {
			for (const client of server.clients) {
				client.terminate();
			}

			await new Promise((resolve) => server.close(resolve));
		},
	};
};
