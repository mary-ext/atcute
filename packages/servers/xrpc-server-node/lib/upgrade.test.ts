import { once } from 'node:events';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';

import type { XRPCRouterOptions } from '@atcute/xrpc-server';

import { describe, expect, it } from 'vitest';

import { PATH, type TestServer, labels, startServer } from './_test-util/server.ts';

const upgradeRequest = (
	path: string,
	{
		method = 'GET',
		host = 'localhost',
		headers = [],
	}: { method?: string; host?: string; headers?: string[] } = {},
): string => {
	return [
		`${method} ${path} HTTP/1.1`,
		`Host: ${host}`,
		`Connection: Upgrade`,
		`Upgrade: websocket`,
		...headers,
		'\r\n',
	].join('\r\n');
};

/** sends a raw request, gives what's received until the server hangs up */
const sendRaw = async (port: number, request: string): Promise<string> => {
	const socket = net.connect(port, '127.0.0.1');
	socket.on('error', () => {});
	socket.write(request);

	let received = '';
	socket.setEncoding('utf8').on('data', (chunk: string) => (received += chunk));
	await once(socket, 'close');

	return received;
};

const expectAlive = async (server: TestServer): Promise<void> => {
	const response = await fetch(`http://127.0.0.1:${server.port}/xrpc/_health`);
	await expect(response.text()).resolves.toBe('ok');
};

const noop = async function* () {};

describe('requests', () => {
	it('reach the router with their headers and query', async () => {
		const requests: Request[] = [];
		await using server = await startServer(noop, {
			router: {
				middlewares: [
					(request, next) => {
						requests.push(request);
						return next(request);
					},
				],
			},
		});

		const client = net.connect(server.port, '127.0.0.1').setEncoding('utf8');
		client.write(
			upgradeRequest(`${PATH}?cursor=42`, {
				host: 'labeler.test:8080',
				headers: [
					'X-Single: hello',
					'Set-Cookie: a=1',
					'Set-Cookie: b=2',
					'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
					'Sec-WebSocket-Version: 13',
				],
			}),
		);

		const [response] = await once(client, 'data');
		client.destroy();

		expect(response).toMatch(/^HTTP\/1\.1 101 /);
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url).toBe(`http://labeler.test:8080${PATH}?cursor=42`);
		expect(requests[0]!.headers.get('x-single')).toBe('hello');
		expect(requests[0]!.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
	});

	it.each([
		{ path: '/xrpc/com.example.unknown', status: 404, body: 'Not Found' },
		{
			path: `${PATH}?cursor=invalid`,
			status: 400,
			body: expect.stringContaining('"error":"InvalidRequest"'),
		},
	])('to $path get the response of the router', async ({ path, status, body }) => {
		await using server = await startServer(noop);

		const response = await sendRaw(server.port, upgradeRequest(path));
		const [head, ...rest] = response.split('\r\n\r\n');

		expect(head).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
		expect(head).toMatch(/^content-type: /m);
		expect(rest.join('\r\n\r\n')).toEqual(body);
	});

	it('are rejected if they are not upgrades', async () => {
		await using server = await startServer(noop);

		const response = await fetch(`http://127.0.0.1:${server.port}${PATH}`);
		expect(response.status).toBe(400);
	});

	it('are rejected if they do not come through the upgrade listener', async () => {
		await using server = await startServer(noop);

		const response = await server.router.fetch(
			new Request(`http://localhost${PATH}`, { headers: { connection: 'upgrade', upgrade: 'websocket' } }),
		);

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({ message: 'WebSocket upgrade failed' });
	});
});

describe('sharing a server', () => {
	it('leaves upgrades outside of /xrpc/ to other listeners', async () => {
		await using server = await startServer(noop);
		server.instance.on('upgrade', (_request, socket: Duplex) => socket.end('someone else'));

		await expect(sendRaw(server.port, upgradeRequest('/vite-hmr'))).resolves.toBe('someone else');
	});

	it('works through a listener wrapped by the caller', async () => {
		await using server = await startServer(
			async function* () {
				yield labels(1);
			},
			{ inject: false },
		);

		const listener = server.ws.createUpgradeListener(server.router);
		let calls = 0;
		server.instance.on('upgrade', (request, socket: Duplex, head: Buffer) => {
			calls++;
			void listener(request, socket, head);
		});

		await expect(server.connect().closed).resolves.toHaveLength(1);
		expect(calls).toBe(1);
	});
});

/** starts a server exposing the socket of its first upgrade, and when the listener is done with it */
const startExposed = async (options?: XRPCRouterOptions) => {
	const server = await startServer(noop, {
		inject: false,
		router: { handleHealthCheck: () => new Response('ok'), ...options },
	});

	const listener = server.ws.createUpgradeListener(server.router);
	const upgrade = Promise.withResolvers<{ socket: Duplex; done: Promise<void> }>();
	server.instance.on('upgrade', (request, socket: Duplex, head: Buffer) => {
		upgrade.resolve({ socket, done: listener(request, socket, head) });
	});

	return { server, upgrade: upgrade.promise };
};

// an error left unhandled fails the test run, or would crash the process outside of it
describe('hostile input', () => {
	it.each([
		['a malformed host', { host: '[' }],
		['an out of range port', { host: 'localhost:99999999' }],
		['a method forbidden by fetch', { method: 'TRACE' }],
	])('survives %s', async (_name, options) => {
		const { server, upgrade } = await startExposed();
		await using _server = server;

		const received = sendRaw(server.port, upgradeRequest('/xrpc/x.y.z', options));
		await (
			await upgrade
		).done;

		await expect(received).resolves.toBe('');
		await expectAlive(server);
	});

	it('survives a reset while the router is working on a response', async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { server, upgrade } = await startExposed({
			async handleNotFound() {
				entered.resolve();
				await release.promise;
				return new Response('Not Found', { status: 404 });
			},
		});
		await using _server = server;

		const client = net.connect(server.port, '127.0.0.1');
		client.write(upgradeRequest('/xrpc/x.y.z'));

		const { socket, done } = await upgrade;
		await entered.promise;

		const closed = new Promise((resolve) => socket.once('close', resolve));
		client.resetAndDestroy();
		await closed;

		release.resolve();
		await done;
		await expectAlive(server);
	});

	it('survives a reset of a connection left to other listeners', async () => {
		const { server, upgrade } = await startExposed();
		await using _server = server;

		const client = net.connect(server.port, '127.0.0.1');
		client.write(upgradeRequest('/some/other/path'));

		const { socket, done } = await upgrade;
		await done;

		const closed = new Promise((resolve) => socket.once('close', resolve));
		client.resetAndDestroy();
		await closed;

		await expectAlive(server);
	});
});
