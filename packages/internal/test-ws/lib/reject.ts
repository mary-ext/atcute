import { once } from 'node:events';
import { createServer } from 'node:http';

/** server which refuses every connection */
export interface RejectingServer extends AsyncDisposable {
	url: string;
	/** headers of each plain request */
	requests: NodeJS.Dict<string | string[]>[];
}

/**
 * starts a server which refuses every connection, giving the same answer to plain requests
 *
 * @param status response status
 * @param body response body
 * @returns the server, to be disposed at the end of the test
 */
export const startRejecting = async (status: number, body: string): Promise<RejectingServer> => {
	const requests: RejectingServer['requests'] = [];

	const server = createServer((request, response) => {
		requests.push(request.headers);
		response.writeHead(status).end(body);
	});
	server.on('upgrade', (_request, socket) => {
		socket.end(`HTTP/1.1 ${status} Nope\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
	});

	server.listen(0, '127.0.0.1');
	await once(server, 'listening');

	const address = server.address();
	if (typeof address !== 'object' || address === null) {
		throw new Error(`unexpected address`);
	}

	return {
		url: `ws://127.0.0.1:${address.port}`,
		requests,
		async [Symbol.asyncDispose]() {
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
};
