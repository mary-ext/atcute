import { describe, expect, it } from 'bun:test';

import { ComAtprotoLabelSubscribeLabels } from '@atcute/atproto';
import { decode, decodeFirst } from '@atcute/cbor';
import { type SubscriptionHandler, XRPCRouter } from '@atcute/xrpc-server';

import { type CreateBunWebSocketOptions, createBunWebSocket } from './index.ts';

// this covers the same ground as the tests of the node adapter. they aren't shared since they run under different
// test runners, and helpers can't be imported from another package

type Handler = SubscriptionHandler<typeof ComAtprotoLabelSubscribeLabels.mainSchema>;

const PATH = '/xrpc/com.atproto.label.subscribeLabels';

const labels = (seq: number) => ({
	$type: 'com.atproto.label.subscribeLabels#labels' as const,
	labels: [],
	seq,
});

/** what a client receives for `labels(seq)` */
const labelsFrame = (seq: number) => ({ header: { op: 1, t: '#labels' }, body: { labels: [], seq } });

const decodeMessage = (data: unknown): unknown => {
	if (!(data instanceof Uint8Array)) {
		return data;
	}

	// bun hands out node buffers, which decode to more buffers
	const [header, remainder] = decodeFirst(new Uint8Array(data));
	return { header, body: decode(remainder) };
};

const waitForAbort = (signal: AbortSignal): Promise<void> => {
	return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
};

const setup = (handler: Handler, options?: CreateBunWebSocketOptions) => {
	const ws = createBunWebSocket(options);
	const router = new XRPCRouter({ websocket: ws.adapter, handleHealthCheck: () => new Response('ok') });
	router.addSubscription(ComAtprotoLabelSubscribeLabels.mainSchema, { handler });

	return ws.wrap(router);
};

const connect = (server: { port?: number }, protocols?: string[]) => {
	const socket = new WebSocket(`ws://localhost:${server.port}${PATH}`, protocols);
	const first = Promise.withResolvers<unknown>();
	const closed = Promise.withResolvers<{ received: unknown[]; failed: boolean }>();

	const received: unknown[] = [];
	let failed = false;

	socket.onmessage = ({ data }) => {
		received.push(decodeMessage(data));
		first.resolve(received[0]);
	};
	socket.onerror = () => {
		failed = true;
	};
	socket.onclose = () => closed.resolve({ received, failed });

	return { socket, first: first.promise, closed: closed.promise };
};

describe('subscriptions', () => {
	it('delivers everything the handler yields before closing', async () => {
		const wrapped = setup(async function* () {
			for (let seq = 0; seq < 512; seq++) {
				yield labels(seq);
			}
		});
		using server = Bun.serve({ ...wrapped, port: 0 });

		expect(await connect(server).closed).toEqual({
			received: Array.from({ length: 512 }, (_, seq) => labelsFrame(seq)),
			failed: false,
		});
	});

	it('echoes the negotiated subprotocol', async () => {
		const wrapped = setup(async function* () {
			yield labels(1);
		});
		using server = Bun.serve({ ...wrapped, port: 0 });

		const { socket, closed } = connect(server, ['acme.unknown.proto', 'xrpc.v1.json']);
		const opened = Promise.withResolvers<string>();
		socket.onopen = () => opened.resolve(socket.protocol);

		expect((await closed).received).toEqual([JSON.stringify({ $type: 'message', payload: labels(1) })]);
		expect(await opened.promise).toBe('xrpc.v1.json');
	});

	it('does not echo unknown subprotocols', async () => {
		const wrapped = setup(async function* () {});
		using server = Bun.serve({ ...wrapped, port: 0 });

		// clients have to fail the handshake when none of what they offered is selected
		expect(await connect(server, ['acme.unknown.proto']).closed).toEqual({ received: [], failed: true });
	});

	it('aborts the handler when the client disconnects', async () => {
		const stopped = Promise.withResolvers<unknown>();
		const wrapped = setup(async function* ({ signal }) {
			yield labels(0);
			await waitForAbort(signal);
			stopped.resolve(signal.reason);
		});
		using server = Bun.serve({ ...wrapped, port: 0 });

		const client = connect(server);
		await client.first;
		client.socket.close(4000);

		expect(await stopped.promise).toEqual(new Error('WebSocket connection closed with code 4000'));
	});
});

describe('requests', () => {
	it('reach the router if they are not upgrades', async () => {
		const wrapped = setup(async function* () {});
		using server = Bun.serve({ ...wrapped, port: 0 });

		const health = await fetch(`http://localhost:${server.port}/xrpc/_health`);
		expect(await health.text()).toBe('ok');

		const response = await fetch(`http://localhost:${server.port}${PATH}`);
		expect(response.status).toBe(400);
	});

	it('are rejected when bun fails to upgrade them', async () => {
		const wrapped = setup(async function* () {});

		const response = await wrapped.fetch(
			upgradeRequest(),
			mockServer(() => false),
		);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: 'InvalidRequest', message: 'WebSocket upgrade failed' });
	});

	it('cannot be upgraded before the server is known', async () => {
		const { adapter } = createBunWebSocket();

		const error = await Promise.resolve(adapter.upgrade(upgradeRequest(), () => {})).catch(
			(err: unknown) => err,
		);

		expect(error).toEqual(new Error('server not defined yet'));
	});
});

/** opens a mock connection reporting these amounts as buffered, the last one forever */
const openBuffered = async (amounts: number[]) => {
	const reads: number[] = [];
	const yielded: { seq: number; reads: number[] }[] = [];

	const wrapped = setup(
		async function* () {
			for (let seq = 0; seq < 2; seq++) {
				yielded.push({ seq, reads: [...reads] });
				yield labels(seq);
			}
		},
		{ highWaterMark: 100, lowWaterMark: 20 },
	);

	let data: unknown;
	await wrapped.fetch(
		upgradeRequest(),
		mockServer((_request, options) => {
			data = options?.data;
			return true;
		}),
	);

	const sent = Promise.withResolvers<void>();
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial mock of Bun.ServerWebSocket
	const ws = {
		data,
		readyState: 1,
		sendBinary: () => sent.resolve(),
		getBufferedAmount() {
			const amount = amounts[Math.min(reads.length, amounts.length - 1)]!;
			reads.push(amount);
			return amount;
		},
		close() {},
	} as unknown as Parameters<NonNullable<typeof wrapped.websocket.open>>[0];

	return {
		yielded,
		sent: sent.promise,
		done: Promise.resolve(wrapped.websocket.open!(ws)),
		disconnect: () => wrapped.websocket.close!(ws, 1000, ''),
	};
};

describe('backpressure', () => {
	it('pauses past the high water mark, until below the low water mark', async () => {
		const { yielded, done } = await openBuffered([200, 200, 50, 10]);
		await done;

		expect(yielded).toEqual([
			{ seq: 0, reads: [] },
			{ seq: 1, reads: [200, 200, 50, 10] },
		]);
	});

	it('does not pause at or below the high water mark', async () => {
		const { yielded, done } = await openBuffered([100]);
		await done;

		expect(yielded[1]).toEqual({ seq: 1, reads: [100] });
	});

	it('stops waiting when the client disconnects', async () => {
		const { yielded, sent, done, disconnect } = await openBuffered([200]);

		await sent;
		await disconnect();
		await done;

		expect(yielded).toHaveLength(1);
	});
});

const upgradeRequest = (): Request => {
	return new Request(`http://localhost${PATH}`, { headers: { connection: 'upgrade', upgrade: 'websocket' } });
};

const mockServer = (upgrade: (request: Request, options?: { data: unknown }) => boolean) => {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial mock of Bun.Server
	return { upgrade } as unknown as Parameters<ReturnType<typeof setup>['fetch']>[1];
};
