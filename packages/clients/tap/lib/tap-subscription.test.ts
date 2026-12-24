import { type Connection, type TestServer, startServer } from '@atcute/internal-test-ws';

import { ValiError } from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { TapSubscription } from './tap-subscription.ts';

/** reconnect without making the test wait */
const FAST_RECONNECT = { minReconnectionDelay: 1, maxReconnectionDelay: 1, minUptime: 1 };

const identityEvent = (id: number) => ({
	id,
	type: 'identity',
	identity: {
		did: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
		handle: 'alice.test',
		is_active: true,
		status: 'active',
	},
});

const send = ({ socket }: Connection, message: unknown) => socket.send(JSON.stringify(message));

const receiveAck = async (connection: Connection): Promise<unknown> => JSON.parse(await connection.receive());

describe('messages', () => {
	it('skips messages it cannot deliver, reporting why', async () => {
		await using server = await startServer();

		const onError = vi.fn();
		const events = new TapSubscription({ url: server.url, onError })[Symbol.asyncIterator]();

		const connection = await server.accept();
		connection.socket.send('not json');
		send(connection, { id: 1, type: 'future' });
		// tap may send its events as binary messages
		connection.socket.send(Buffer.from(JSON.stringify(identityEvent(2))));

		await expect(events.next()).resolves.toMatchObject({ value: { event: { id: 2, handle: 'alice.test' } } });
		expect(onError.mock.calls).toEqual([
			[expect.objectContaining({ message: 'failed to parse tap message' })],
			[expect.any(ValiError)],
		]);

		await events.return?.();
	});

	it('only checks the shape it needs when validation is off', async () => {
		await using server = await startServer();

		const onError = vi.fn();
		const events = new TapSubscription({ url: server.url, validateEvents: false, onError })[
			Symbol.asyncIterator
		]();

		const connection = await server.accept();
		send(connection, null);
		send(connection, { id: 1, type: 'future' });
		send(connection, { ...identityEvent(2), identity: { handle: 'not a handle' } });

		await expect(events.next()).resolves.toMatchObject({
			value: { event: { id: 2, handle: 'not a handle' } },
		});
		expect(onError).toHaveBeenCalledTimes(2);

		await events.return?.();
	});
});

/** receives two messages, then loses the connection before they're acknowledged */
const receiveThenDisconnect = async (server: TestServer) => {
	const disconnected = Promise.withResolvers<unknown>();
	const events = new TapSubscription({
		url: server.url,
		ws: FAST_RECONNECT,
		onConnectionClose: disconnected.resolve,
	})[Symbol.asyncIterator]();

	const connection = await server.accept();
	send(connection, identityEvent(1));
	send(connection, identityEvent(2));
	const messages = [(await events.next()).value!, (await events.next()).value!];

	connection.socket.close();
	await disconnected.promise;

	return { events, messages };
};

describe('acks', () => {
	it('are sent once per message', async () => {
		await using server = await startServer();
		const events = new TapSubscription({ url: server.url })[Symbol.asyncIterator]();

		const connection = await server.accept();
		send(connection, identityEvent(1));
		send(connection, identityEvent(2));

		const first = (await events.next()).value!;
		const second = (await events.next()).value!;
		await Promise.all([first.ack(), first.ack(), second.ack()]);

		await expect(receiveAck(connection)).resolves.toEqual({ type: 'ack', id: 1 });
		await expect(receiveAck(connection)).resolves.toEqual({ type: 'ack', id: 2 });

		await events.return?.();
	});

	it('are held back while disconnected, then sent in order', async () => {
		await using server = await startServer();
		const { events, messages } = await receiveThenDisconnect(server);

		const acks = Promise.all(messages.map((message) => message.ack()));

		const connection = await server.accept();
		await acks;
		await expect(receiveAck(connection)).resolves.toEqual({ type: 'ack', id: 1 });
		await expect(receiveAck(connection)).resolves.toEqual({ type: 'ack', id: 2 });

		await events.return?.();
	});

	it('are rejected once the subscription is closed', async () => {
		await using server = await startServer();
		const { events, messages } = await receiveThenDisconnect(server);

		const pending = expect(messages[0]!.ack()).rejects.toThrow('closed before ack was sent');
		await events.return?.();

		await pending;
		await expect(messages[1]!.ack()).rejects.toThrow('subscription is closed');
	});
});

describe('authentication', () => {
	it.each([
		['the default websocket', undefined],
		['a user-supplied websocket', WebSocket],
	])('sends the admin password with %s', async (_label, ctor) => {
		await using server = await startServer();
		const events = new TapSubscription({
			url: server.url,
			adminPassword: 'hunter2',
			ws: ctor !== undefined ? { WebSocket: ctor } : undefined,
		})[Symbol.asyncIterator]();

		const { headers } = await server.accept();
		// `admin:hunter2`, base64
		expect(headers.authorization).toBe('Basic YWRtaW46aHVudGVyMg==');

		await events.return?.();
	});
});

describe('updateOptions()', () => {
	it('reconnects, keeping its iterators and the ability to ack', async () => {
		await using server = await startServer();
		const subscription = new TapSubscription({ url: server.url });
		const events = subscription[Symbol.asyncIterator]();

		const before = await server.accept();
		expect(before.headers.authorization).toBe(undefined);

		subscription.updateOptions({ adminPassword: 'hunter2' });
		await before.closed;

		const after = await server.accept();
		expect(after.headers.authorization).toBe('Basic YWRtaW46aHVudGVyMg==');

		send(after, identityEvent(1));
		await (await events.next()).value!.ack();
		await expect(receiveAck(after)).resolves.toEqual({ type: 'ack', id: 1 });

		await events.return?.();
		await after.closed;
	});
});
