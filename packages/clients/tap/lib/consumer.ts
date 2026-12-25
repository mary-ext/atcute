import { decodeUtf8From } from '@atcute/uint8array';
import {
	type Awaitable,
	ConnectionError,
	type Interruption,
	type WebSocketLike,
	type WebSocketOptions,
	getBackoffDelay,
	websocket,
} from '@atcute/util-ws';

import { type CollectionFilter, type EventFor, parseCollections } from './collections.ts';
import { TapError, readErrorMessage } from './errors.ts';
import type { SkippedEvent, TapEvent } from './events.ts';
import { readMessage } from './messages.ts';
import { type Batch, Scheduler } from './scheduler.ts';

/** aborts the connection once everything is done */
const CLOSE = Symbol('close');

/** time between pings, as Tap doesn't send anything while there are no events */
const PING_INTERVAL = 30_000;

/** number of events to read ahead, if the socket can be paused */
const MAX_READY = 1_000;

/** time that handlers can take up before letting other tasks run, in milliseconds */
const MAX_BUSY = 10;

/** options shared by all consumers */
export interface BaseConsumeOptions<TFilter extends CollectionFilter = CollectionFilter> extends Pick<
	WebSocketOptions,
	'WebSocket' | 'connectTimeout' | 'idleTimeout'
> {
	/** collections to receive records for, others are skipped. defaults to all */
	collections?: readonly TFilter[];

	/**
	 * delay between reconnections and retries
	 *
	 * @default { min: 1_000, max: 60_000 }
	 */
	backoff?: WebSocketOptions['backoff'];

	/** called before acknowledging a skipped event, stops the consumer if it throws */
	onSkip?: (skipped: SkippedEvent) => Awaitable<unknown>;

	/** called when connected */
	onOpen?: () => void;
	/** called before reconnecting */
	onInterrupt?: (error: ConnectionError, info: Interruption) => void;

	/** signal to stop without waiting for handlers, rejects `done` with its reason */
	signal?: AbortSignal;
}

/** context for a failed event */
export interface FailureInfo<TEvent = TapEvent> {
	/** failed event */
	event: TEvent;
	/** number of failed attempts before this one */
	attempt: number;
}

/** what to do with a failed event, `skip` acknowledges it instead of retrying */
// oxlint-disable-next-line typescript/no-invalid-void-type -- so that callbacks don't have to return anything
export type FailureDecision = 'skip' | undefined | void;

/** decides what to do with a failed event */
export type FailureHandler<TEvent = TapEvent> = (
	error: unknown,
	info: FailureInfo<TEvent>,
) => Awaitable<FailureDecision>;

/** options for consuming events */
export interface ConsumeOptions<
	TFilter extends CollectionFilter = CollectionFilter,
> extends BaseConsumeOptions<TFilter> {
	/**
	 * maximum number of events handled at once, changes to the same record or account stay in order
	 *
	 * @default 16
	 */
	concurrency?: number;

	/** handles an event, acknowledged once it returns. events can be redelivered */
	handle: (event: EventFor<TFilter>) => Awaitable<unknown>;
	/** called when `handle` throws, return `skip` to acknowledge the event instead of retrying */
	onError?: FailureHandler<EventFor<TFilter>>;
}

/** options for consuming events in batches */
export interface ConsumeBatchesOptions<
	TFilter extends CollectionFilter = CollectionFilter,
> extends BaseConsumeOptions<TFilter> {
	/** maximum number of events in a batch, doesn't wait for it to fill up */
	maxSize: number;
	/**
	 * maximum number of batches handled at once
	 *
	 * @default 1
	 */
	concurrency?: number;

	/** handles events in order, acknowledged once it returns. events can be redelivered */
	handle: (events: EventFor<TFilter>[]) => Awaitable<unknown>;
	/**
	 * called when `handle` throws for a single event, return `skip` to acknowledge it instead of retrying.
	 * larger batches are retried one event at a time first.
	 */
	onError?: FailureHandler<EventFor<TFilter>>;
}

/** running consumer */
export interface Consumer extends AsyncDisposable {
	/**
	 * resolves once closed, and rejects with:
	 *
	 * - `TapError` if the password is wrong, or Tap is in webhook mode
	 * - errors thrown by `onError` and `onSkip`
	 * - the abort reason
	 */
	readonly done: Promise<void>;

	/**
	 * stops the consumer after waiting for running handlers
	 *
	 * @returns promise that resolves once disconnected
	 */
	close(): Promise<void>;
}

/** event channel of a service */
export interface Channel {
	url: URL;
	headers: Record<string, string>;
	fetch: typeof globalThis.fetch;
}

interface StartOptions extends BaseConsumeOptions {
	concurrency: number;
	maxBatchSize: number;
	handle: (events: TapEvent[]) => Awaitable<unknown>;
	onError: FailureHandler | undefined;
}

/**
 * starts consuming events
 *
 * @param channel channel to connect to
 * @param options consumer options
 * @returns running consumer
 * @throws {RangeError} if a limit isn't a positive integer, or there are no collections
 * @throws {TypeError} if a collection is invalid
 */
export const startConsumer = (channel: Channel, options: StartOptions): Consumer => {
	const {
		backoff,
		collections: filters,
		concurrency,
		handle,
		maxBatchSize,
		onError,
		onInterrupt,
		onOpen,
		onSkip,
		signal,
		...socketOptions
	} = options;

	assertPositive('concurrency', concurrency);
	assertPositive('maxSize', maxBatchSize);

	const collections = parseCollections(filters);
	const controller = new AbortController();

	let socket: WebSocketLike | undefined;
	const acks = new Set<number>();

	let running = 0;
	let isClosing = false;

	const tasks = new Set<Promise<void>>();
	const retries: { batch: Batch; attempt: number }[] = [];
	const retryTimers = new Set<ReturnType<typeof setTimeout>>();

	let busySince: number | undefined;
	let onRoom: (() => void) | undefined;
	const maxPending = Math.max(MAX_READY, 2 * concurrency * maxBatchSize);

	const ack = (id: number) => {
		acks.add(id);
		flushAcks();
	};

	const flushAcks = () => {
		// held back while disconnected, as Tap still knows about them afterwards
		if (socket?.readyState === 1) {
			for (const id of acks) {
				socket.send(JSON.stringify({ type: 'ack', id }));
			}

			acks.clear();
		}
	};

	const scheduler = new Scheduler({ maxBatchSize, onOutdated: (event) => ack(event.id) });

	/** waits for a task before closing, and stops the consumer if it fails */
	const track = (task: Promise<void>) => {
		const tracked = task
			.catch((err) => controller.abort(err))
			.finally(() => {
				tasks.delete(tracked);
				onRoom?.();
			});

		tasks.add(tracked);
	};

	const attemptBatch = async (batch: Batch, attempt: number) => {
		try {
			await handle([...batch]);
		} catch (err) {
			if (controller.signal.aborted) {
				return;
			}
			if (batch.length > 1) {
				scheduler.split(batch);
				return;
			}

			const event = batch[0]!;
			const decision = await onError?.(err, { event, attempt });

			if (decision !== 'skip') {
				if (controller.signal.aborted) {
					return;
				}

				const timer = setTimeout(
					() => {
						retryTimers.delete(timer);
						retries.push({ batch, attempt: attempt + 1 });
						pump();
					},
					getBackoffDelay(attempt, backoff),
				);

				retryTimers.add(timer);
				return;
			}
		}

		scheduler.finish(batch);
		for (const event of batch) {
			ack(event.id);
		}
	};

	/** @returns whether handlers were running for too long, in which case it continues later */
	const isBusy = (): boolean => {
		if (busySince === undefined) {
			busySince = performance.now();

			// only gets to run once there's nothing left to do
			setTimeout(() => {
				busySince = undefined;
				pump();
			}, 0);
		}

		return performance.now() - busySince > MAX_BUSY;
	};

	const pump = () => {
		// oxlint-disable-next-line no-unmodified-loop-condition -- modified by `close()`
		while (!isClosing && !controller.signal.aborted && running < concurrency) {
			if ((retries.length === 0 && scheduler.readySize === 0) || isBusy()) {
				break;
			}

			const { attempt, batch } = retries.shift() ?? { attempt: 0, batch: scheduler.take() };
			if (batch === undefined) {
				break;
			}

			running++;
			track(
				attemptBatch(batch, attempt).finally(() => {
					running--;
					pump();
				}),
			);
		}

		onRoom?.();
	};

	const receive = (message: string) => {
		const result = readMessage(message, collections);

		if (result.ok) {
			scheduler.add(result.event);
			pump();
			return;
		}

		const { id, skipped } = result;

		track(
			(async () => {
				await onSkip?.(skipped);

				if (id !== undefined) {
					ack(id);
				}
			})(),
		);
	};

	const isFull = () => {
		return !isClosing && !controller.signal.aborted && scheduler.readySize + tasks.size >= maxPending;
	};

	/** waits for events to be handled, if the socket can be paused in the meantime */
	const waitForRoom = async () => {
		// Tap keeps redelivering events until they're acknowledged. other sockets have to be read regardless, as
		// duplicates would pile up in their buffer, while the number of distinct events is limited by Tap
		if (socket?.pause === undefined) {
			return;
		}

		while (isFull()) {
			await new Promise<void>((resolve) => (onRoom = resolve));
			onRoom = undefined;
		}
	};

	const run = async () => {
		const wsUrl = new URL(channel.url);
		wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';

		const messages = websocket(wsUrl.href, {
			...socketOptions,
			backoff,
			headers: channel.headers,
			pingInterval: PING_INTERVAL,
			signal: controller.signal,
			fetch: channel.fetch,
			mapRejection,
			shouldReconnect: (error) => error instanceof ConnectionError,
			onOpen: (currentSocket) => {
				socket = currentSocket;
				scheduler.reset();
				flushAcks();

				onOpen?.();
			},
			onInterrupt: (error, info) => {
				if (error instanceof ConnectionError) {
					onInterrupt?.(error, info);
				}
			},
		});

		try {
			for await (const message of messages) {
				// anything new would be left unhandled
				if (!isClosing) {
					receive(typeof message === 'string' ? message : decodeUtf8From(message));
					await waitForRoom();
				}
			}
		} catch (err) {
			if (err !== CLOSE) {
				throw err;
			}
		} finally {
			controller.abort(CLOSE);

			for (const timer of retryTimers) {
				clearTimeout(timer);
			}
		}
	};

	controller.signal.addEventListener('abort', () => onRoom?.());

	if (signal?.aborted) {
		controller.abort(signal.reason);
	} else {
		signal?.addEventListener('abort', () => controller.abort(signal.reason), { signal: controller.signal });
	}

	const done = run();

	const consumer: Consumer = {
		done,
		async close() {
			isClosing = true;
			onRoom?.();

			const stopped = done.catch(() => {});

			while (tasks.size > 0 && !controller.signal.aborted) {
				// a failure doesn't wait for the rest
				await Promise.race([Promise.all(tasks), stopped]);
			}

			controller.abort(CLOSE);

			await stopped;
		},
		async [Symbol.asyncDispose]() {
			await consumer.close();
		},
	};

	return consumer;
};

const mapRejection = async (response: Response): Promise<TapError | undefined> => {
	const message = await readErrorMessage(response);

	// valid requests are also rejected with 400, as they aren't upgrades
	if (response.status === 401 || (response.status === 400 && message.includes('webhook mode'))) {
		return new TapError(response.status, message);
	}
};

const assertPositive = (name: string, value: number) => {
	if (!Number.isInteger(value) || value < 1) {
		throw new RangeError(`expected ${name} to be a positive integer; actual=${value}`);
	}
};
