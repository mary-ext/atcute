import { decode, decodeFirst } from '@atcute/cbor';
import * as v from '@atcute/lexicons/validations';

import { describe, expect, it, vi } from 'vitest';

import { type MockWebSocketOptions, createMockWebSocket } from '../_test-util/websocket.ts';

import { XRPCRouter, type XRPCRouterOptions } from './router.ts';
import { XRPCSubscriptionError } from './xrpc-error.ts';

const PATH = '/xrpc/com.example.subscription';

const schema = v.subscription('com.example.subscription', {
	params: v.object({ cursor: v.optional(v.integer()) }),
	message: v.object({ seq: v.integer() }),
});

const variantSchema = v.subscription('com.example.subscription', {
	params: null,
	message: v.variant([
		v.object({ $type: v.literal('com.example.subscription#foo'), foo: v.string() }),
		v.object({ $type: v.literal('com.other.defs#bar'), bar: v.integer() }),
	]),
});

const setup = (options?: XRPCRouterOptions, wsOptions?: MockWebSocketOptions) => {
	const ws = createMockWebSocket(wsOptions);
	const router = new XRPCRouter({ websocket: ws.adapter, ...options });

	return { router, subscribe: ws.subscribe.bind(undefined, router) };
};

/** decodes a frame of any subprotocol. `xrpc.v0.cbor` frames become `[header, body]` */
const decodeFrame = (frame: string | Uint8Array): unknown => {
	if (typeof frame === 'string') {
		return JSON.parse(frame);
	}

	const [first, remainder] = decodeFirst(frame);
	return remainder.length > 0 ? [first, decode(remainder)] : first;
};

const waitForAbort = (signal: AbortSignal): Promise<void> => {
	return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
};

describe('upgrade', () => {
	it.each([
		['no upgrade headers', {}],
		['another upgrade', { connection: 'upgrade', upgrade: 'h2c' }],
		['no upgrade token in Connection', { connection: 'keep-alive, upgraded', upgrade: 'websocket' }],
		['a missing Connection header', { upgrade: 'websocket' }],
	])('rejects requests with %s', async (_name, headers) => {
		const { router } = setup();
		router.addSubscription(schema, { async *handler() {} });

		const response = await router.fetch(new Request(`http://localhost${PATH}`, { headers: { ...headers } }));

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({ message: 'invalid WebSocket upgrade' });
	});

	it.each(['upgrade', 'Upgrade', 'keep-alive, Upgrade', 'upgrade ,\tkeep-alive'])(
		'accepts the Connection header %j',
		async (connection) => {
			const { router, subscribe } = setup();
			router.addSubscription(schema, { async *handler() {} });

			const session = await subscribe(PATH, { connection });
			await expect(session.closed).resolves.toEqual({ code: 1000, reason: '' });
		},
	);

	it('rejects requests the adapter declines to upgrade', async () => {
		const { router } = setup({ websocket: { upgrade: () => undefined } });
		router.addSubscription(schema, { async *handler() {} });

		const response = await router.fetch(
			new Request(`http://localhost${PATH}`, { headers: { connection: 'upgrade', upgrade: 'websocket' } }),
		);

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({
			error: 'InvalidRequest',
			message: 'WebSocket upgrade failed',
		});
	});

	it('validates params before upgrading', async () => {
		const { router, subscribe } = setup();
		const handler = vi.fn(async function* () {});
		router.addSubscription(schema, { handler });

		await expect(subscribe(`${PATH}?cursor=notanint`)).rejects.toThrow('expected an upgrade, got 400');
		expect(handler).not.toHaveBeenCalled();

		await (
			await subscribe(`${PATH}?cursor=42`)
		).closed;
		expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ params: { cursor: 42 } }));
	});

	it('requires an adapter', () => {
		const router = new XRPCRouter();

		expect(() => router.addSubscription(schema, { async *handler() {} })).toThrow(
			'WebSocket adapter not configured',
		);
	});
});

describe('messages', () => {
	it('sends every message in order, then closes', async () => {
		const { router, subscribe } = setup();
		router.addSubscription(
			{ mainSchema: schema },
			{
				async *handler() {
					yield { seq: 1 };
					yield { seq: 2 };
				},
			},
		);

		const session = await subscribe(PATH);

		await expect(session.closed).resolves.toEqual({ code: 1000, reason: '' });
		expect(session.frames.map(decodeFrame)).toEqual([
			[{ op: 1 }, { seq: 1 }],
			[{ op: 1 }, { seq: 2 }],
		]);
	});

	it.each([
		{
			subprotocol: 'xrpc.v0.cbor' as const,
			binary: true,
			// types from this lexicon are relative
			messages: [
				[{ op: 1, t: '#foo' }, { foo: 'hello' }],
				[{ op: 1, t: 'com.other.defs#bar' }, { bar: 42 }],
			],
			error: [{ op: -1 }, { error: 'FutureCursor', message: 'too far ahead' }],
			bareError: [{ op: -1 }, { error: 'FutureCursor' }],
		},
		...(['xrpc.v1.cbor', 'xrpc.v1.json'] as const).map((subprotocol) => ({
			subprotocol,
			binary: subprotocol === 'xrpc.v1.cbor',
			messages: [
				{ $type: 'message', payload: { $type: 'com.example.subscription#foo', foo: 'hello' } },
				{ $type: 'message', payload: { $type: 'com.other.defs#bar', bar: 42 } },
			],
			error: { $type: 'error', error: 'FutureCursor', message: 'too far ahead' },
			bareError: { $type: 'error', error: 'FutureCursor' },
		})),
	])('frames messages and errors for $subprotocol', async (expected) => {
		const { router, subscribe } = setup();
		let message: string | undefined = 'too far ahead';

		router.addSubscription(variantSchema, {
			async *handler({ subprotocol }) {
				expect(subprotocol).toBe(expected.subprotocol);

				yield { $type: 'com.example.subscription#foo', foo: 'hello' };
				yield { $type: 'com.other.defs#bar', bar: 42 };
				throw new XRPCSubscriptionError({ error: 'FutureCursor', message });
			},
		});

		const session = await subscribe(PATH, { protocols: [expected.subprotocol] });

		await expect(session.closed).resolves.toEqual({ code: 1008, reason: 'FutureCursor' });
		expect(session.protocol).toBe(expected.subprotocol);
		expect(session.frames.every((frame) => typeof frame !== 'string')).toBe(expected.binary);
		expect(session.frames.map(decodeFrame)).toEqual([...expected.messages, expected.error]);

		message = undefined;
		const bare = await subscribe(PATH, { protocols: [expected.subprotocol] });
		await bare.closed;
		expect(decodeFrame(bare.frames.at(-1)!)).toEqual(expected.bareError);
	});
});

const open = async (
	config: { declared?: string; subprotocols?: string[] },
	protocols: string[] | undefined,
) => {
	const { router, subscribe } = setup();
	let used: string | undefined;

	router.addSubscription(
		v.subscription('com.example.subscription', {
			params: null,
			message: v.object({ seq: v.integer() }),
			subprotocol: config.declared,
		}),
		{
			subprotocols: config.subprotocols,
			// oxlint-disable-next-line require-yield
			async *handler({ subprotocol }) {
				used = subprotocol;
			},
		},
	);

	const session = await subscribe(PATH, { protocols });
	await session.closed;

	return { echoed: session.protocol, used };
};

describe('subprotocol negotiation', () => {
	it.each([
		['nothing', undefined, undefined, 'xrpc.v0.cbor'],
		['the default', ['xrpc.v0.cbor'], 'xrpc.v0.cbor', 'xrpc.v0.cbor'],
		[
			'several, by order of preference',
			['acme', 'xrpc.v1.cbor', 'xrpc.v1.json'],
			'xrpc.v1.cbor',
			'xrpc.v1.cbor',
		],
		['one in the wrong case', ['XRPC.V1.JSON'], undefined, 'xrpc.v0.cbor'],
	])('when offered %s', async (_name, offered, echoed, used) => {
		await expect(open({}, offered)).resolves.toEqual({ echoed, used });
	});

	it('uses the subprotocol declared by the lexicon when none is negotiated', async () => {
		await expect(open({ declared: 'xrpc.v1.json' }, undefined)).resolves.toEqual({
			echoed: undefined,
			used: 'xrpc.v1.json',
		});
	});

	it('only negotiates the configured subprotocols', async () => {
		const config = { declared: 'xrpc.v1.json', subprotocols: ['xrpc.v1.json'] };

		await expect(open(config, ['xrpc.v0.cbor'])).resolves.toEqual({
			echoed: undefined,
			used: 'xrpc.v1.json',
		});
		await expect(open(config, ['xrpc.v0.cbor', 'xrpc.v1.json'])).resolves.toEqual({
			echoed: 'xrpc.v1.json',
			used: 'xrpc.v1.json',
		});
	});

	it.each([
		[{ declared: 'acme.custom.v1' }, 'unsupported XRPC subscription subprotocol: acme.custom.v1'],
		[
			{ subprotocols: ['xrpc.v0.cbor', 'acme.custom.v1'] },
			'unsupported XRPC subscription subprotocol: acme.custom.v1',
		],
		[
			{ subprotocols: ['xrpc.v1.json'] },
			'configured subprotocols must include the lexicon default (xrpc.v0.cbor)',
		],
	])('refuses the configuration %j', async (config, message) => {
		await expect(open(config, undefined)).rejects.toThrow(message);
	});
});

describe('flow control', () => {
	it('waits for each message to be sent and drained before asking for the next', async () => {
		const events: string[] = [];
		const { router, subscribe } = setup(undefined, {
			async send() {
				events.push('send');
				await Promise.resolve();
				events.push('sent');
			},
			async drain() {
				events.push('drain');
				await Promise.resolve();
				events.push('drained');
			},
		});

		router.addSubscription(schema, {
			async *handler() {
				events.push('first');
				yield { seq: 0 };
				events.push('second');
				yield { seq: 1 };
			},
		});

		await (
			await subscribe(PATH)
		).closed;

		const cycle = ['send', 'sent', 'drain', 'drained'];
		expect(events).toEqual(['first', ...cycle, 'second', ...cycle]);
	});

	it.each(['send', 'drain'] as const)(
		'stops the handler when the client is gone after %s()',
		async (phase) => {
			const { router, subscribe } = setup(undefined, {
				send: (_data, disconnect) => (phase === 'send' ? disconnect() : undefined),
				drain: (disconnect) => (phase === 'drain' ? disconnect() : undefined),
			});

			const stopped = Promise.withResolvers<boolean>();
			let resumed = false;

			router.addSubscription(schema, {
				async *handler({ signal }) {
					try {
						yield { seq: 0 };
						resumed = true;
						yield { seq: 1 };
					} finally {
						stopped.resolve(signal.aborted);
					}
				},
			});

			const session = await subscribe(PATH);

			await expect(stopped.promise).resolves.toBe(true);
			expect(resumed).toBe(false);
			expect(session.frames).toHaveLength(1);
		},
	);
});

describe('errors', () => {
	it('closes the connection and reports unexpected errors, ignoring a throwing observer', async () => {
		const onSocketError = vi.fn(() => {
			throw new Error('observer boom');
		});
		const { router, subscribe } = setup({ onSocketError });
		const error = new Error('boom');

		router.addSubscription(schema, {
			// oxlint-disable-next-line require-yield
			async *handler() {
				throw error;
			},
		});

		const session = await subscribe(PATH);

		await expect(session.closed).resolves.toEqual({ code: 1011, reason: 'internal server error' });
		expect(session.frames).toEqual([]);
		expect(onSocketError).toHaveBeenCalledExactlyOnceWith({ error, request: expect.any(Request) });
	});

	it('does not report subscription errors, or errors from aborted requests', async () => {
		const onSocketError = vi.fn();
		const { router, subscribe } = setup({ onSocketError });
		const controller = new AbortController();

		let error: Error = new XRPCSubscriptionError({ error: 'FutureCursor' });
		router.addSubscription(schema, {
			// oxlint-disable-next-line require-yield
			async *handler() {
				throw error;
			},
		});

		await (
			await subscribe(PATH)
		).closed;

		error = new Error('aborted');
		controller.abort();
		await (
			await subscribe(PATH, { signal: controller.signal })
		).closed;

		expect(onSocketError).not.toHaveBeenCalled();
	});

	it('does not report errors caused by the client disconnecting', async () => {
		const onSocketError = vi.fn();
		const { router, subscribe } = setup({ onSocketError });

		router.addSubscription(schema, {
			// oxlint-disable-next-line require-yield
			async *handler({ signal }) {
				await waitForAbort(signal);
				throw new Error('cancelled');
			},
		});

		const session = await subscribe(PATH);
		session.disconnect();

		// lets the rejection travel from the handler to the router
		await new Promise((resolve) => setImmediate(resolve));
		expect(onSocketError).not.toHaveBeenCalled();
	});

	it('closes with the error even if its frame cannot be sent', async () => {
		const { router, subscribe } = setup(undefined, {
			send() {
				throw new Error('socket is closed');
			},
		});

		router.addSubscription(schema, {
			// oxlint-disable-next-line require-yield
			async *handler() {
				throw new XRPCSubscriptionError({ error: 'ConsumerTooSlow' });
			},
		});

		const session = await subscribe(PATH);
		await expect(session.closed).resolves.toEqual({ code: 1008, reason: 'ConsumerTooSlow' });
	});
});
