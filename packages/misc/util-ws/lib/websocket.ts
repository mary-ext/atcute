import { type Frame, connect } from './connection.ts';
import { ConnectionError } from './errors.ts';
import { getRejection, isRejection } from './rejection.ts';
import type { Awaitable, WebSocketConstructor, WebSocketLike } from './types.ts';

export type { Frame };

/** exponential backoff with ±50% jitter */
export interface Backoff {
	/** initial delay in milliseconds */
	min: number;
	/** maximum delay in milliseconds, before jitter */
	max: number;
}

const DEFAULT_BACKOFF: Backoff = { min: 1_000, max: 60_000 };

/**
 * gets a randomized delay before the next attempt
 *
 * @param attempt number of failed attempts before the last one
 * @param backoff delay limits, defaults to between 1 and 60 seconds
 * @returns delay in milliseconds
 */
export const getBackoffDelay = (attempt: number, backoff: Backoff = DEFAULT_BACKOFF): number => {
	return Math.min(backoff.min * 2 ** attempt, backoff.max) * (0.5 + Math.random());
};

/** context for deciding whether to reconnect */
export interface ReconnectInfo {
	/** number of consecutive failed connections before this one */
	attempt: number;
	/** whether the connection was established */
	connected: boolean;
	/** whether any frames were received */
	received: boolean;
}

/** upcoming reconnection */
export interface Interruption extends ReconnectInfo {
	/** delay before reconnecting in milliseconds */
	delay: number;
}

/** options for the WebSocket client */
export interface WebSocketOptions {
	/**
	 * custom WebSocket constructor
	 *
	 * @default globalThis.WebSocket
	 */
	WebSocket?: WebSocketConstructor;

	/** subprotocols to offer. connecting fails if the server selects none */
	protocols?: string[];
	/** upgrade request headers, or a function called on every connection attempt. not supported by browsers */
	headers?: Record<string, string> | (() => Awaitable<Record<string, string>>);

	/**
	 * maximum time to connect in milliseconds
	 *
	 * @default 10_000
	 */
	connectTimeout?: number;
	/**
	 * maximum time to wait for a frame or pong in milliseconds, before the connection is considered dead.
	 * functions are called on every wait
	 *
	 * @default 300_000
	 */
	idleTimeout?: number | (() => number);
	/**
	 * time between pings in milliseconds, keeps quiet connections from being considered dead. only supported by
	 * `ws` and Bun, does nothing otherwise
	 */
	pingInterval?: number;
	/**
	 * maximum bytes to buffer for slow consumers. pauses the socket if supported, otherwise disconnects and
	 * yields what's buffered before reconnecting
	 *
	 * @default 8_388_608
	 */
	maxBufferedBytes?: number;

	/**
	 * delay between reconnections
	 *
	 * @default { min: 1_000, max: 60_000 }
	 */
	backoff?: Backoff;
	/**
	 * gets the error for a rejected connection, as WebSocket clients don't expose why it was. called with the
	 * response to a regular request for the same URL, return `undefined` if it doesn't tell
	 *
	 * by default, rejections are the same as any other connection error
	 */
	mapRejection?: (response: Response) => Awaitable<unknown>;
	/** custom fetch function, only used for `mapRejection` */
	fetch?: typeof globalThis.fetch;
	/**
	 * decides whether to reconnect after a connection error, or one passed to `throw()`. if not, iteration ends
	 * on a normal close (code 1000), and throws the error otherwise.
	 *
	 * by default, reconnects after any {@link ConnectionError} except normal closes
	 */
	shouldReconnect?: (error: unknown, info: ReconnectInfo) => Awaitable<boolean>;

	/** called when connected, with a socket to send frames on */
	onOpen?: (socket: WebSocketLike) => void;
	/** called before reconnecting */
	onInterrupt?: (error: unknown, info: Interruption) => void;

	/** signal to close the connection, rejects iteration with its reason */
	signal?: AbortSignal;
}

/** time until a connection without frames is considered successful, in milliseconds */
const STABLE_AFTER = 30_000;

/**
 * connects to a WebSocket, reconnecting as needed
 *
 * reconnections wait until all received frames are consumed, so `url` can depend on the consumer's progress.
 * `throw()` drops the connection and its buffered frames, then treats the error like a connection error.
 *
 * @param url WebSocket URL, or a function called on every connection attempt
 * @param options connection options
 * @returns received frames
 * @throws {ConnectionError} if the connection is lost and `shouldReconnect` returns false
 * @throws the abort reason
 */
export const websocket = async function* (
	url: string | (() => Awaitable<string>),
	options: WebSocketOptions = {},
): AsyncGenerator<Frame, void, void> {
	const {
		WebSocket = globalThis.WebSocket,
		backoff,
		connectTimeout = 10_000,
		fetch = globalThis.fetch,
		headers,
		idleTimeout = 300_000,
		mapRejection,
		maxBufferedBytes = 8 * 1_024 * 1_024,
		onInterrupt,
		onOpen,
		pingInterval,
		protocols = [],
		shouldReconnect = isRecoverable,
		signal,
	} = options;

	let attempt = 0;

	while (true) {
		let received = false;
		let openedAt: number | undefined;
		let target: { url: string; headers: Record<string, string> | undefined } | undefined;
		let failure: unknown;

		signal?.throwIfAborted();

		try {
			const [currentUrl, currentHeaders] = await abortable(
				Promise.all([evaluate(url), evaluate(headers)]),
				signal,
			);

			target = { url: currentUrl, headers: currentHeaders };

			const frames = connect(currentUrl, {
				WebSocket,
				protocols,
				headers: currentHeaders,
				connectTimeout,
				idleTimeout,
				maxBufferedBytes,
				pingInterval,
				signal,
				onOpen: (socket) => {
					openedAt = performance.now();
					onOpen?.(socket);
				},
			});

			for await (const frame of frames) {
				received = true;
				yield frame;
				attempt = 0;
			}
		} catch (err) {
			signal?.throwIfAborted();
			failure = err;
		}

		if (openedAt !== undefined && performance.now() - openedAt >= STABLE_AFTER) {
			attempt = 0;
		}

		if (
			mapRejection !== undefined &&
			target !== undefined &&
			openedAt === undefined &&
			isRejection(failure)
		) {
			const options = { fetch, headers: target.headers, mapRejection, signal };
			failure = (await abortable(getRejection(target.url, options), signal)) ?? failure;
		}

		const info: ReconnectInfo = { attempt, connected: openedAt !== undefined, received };
		const willReconnect = await abortable(shouldReconnect(failure, info), signal);

		if (!willReconnect) {
			if (failure instanceof ConnectionError && failure.code === 1000) {
				return;
			}

			throw failure;
		}

		const delay = isImmediate(failure, attempt) ? 0 : getBackoffDelay(attempt, backoff);

		attempt++;

		onInterrupt?.(failure, { ...info, delay });
		await sleep(delay, signal);
	}
};

/** whether the server isn't at fault, in which case waiting would only delay or miss frames */
const isImmediate = (error: unknown, attempt: number): boolean => {
	return (
		attempt === 0 &&
		error instanceof ConnectionError &&
		(error.reason === 'idle' || error.reason === 'overflow')
	);
};

const isRecoverable = (error: unknown): boolean => {
	return error instanceof ConnectionError && error.code !== 1000;
};

const evaluate = async <T extends object | string | undefined>(
	value: T | (() => Awaitable<T>),
): Promise<T> => {
	if (typeof value !== 'function') {
		return value;
	}

	try {
		return await value();
	} catch (err) {
		throw new ConnectionError('failed', `failed to prepare the connection`, { cause: err });
	}
};

const abortable = async <T>(value: Awaitable<T>, signal: AbortSignal | undefined): Promise<T> => {
	if (signal === undefined) {
		return value;
	}

	const aborted = Promise.withResolvers<never>();
	if (signal.aborted) {
		aborted.reject(signal.reason);
	}

	const abort = () => aborted.reject(signal.reason);

	signal.addEventListener('abort', abort);

	try {
		// the abort goes first, it might come from within `value`
		return await Promise.race([aborted.promise, value]);
	} finally {
		signal.removeEventListener('abort', abort);
	}
};

const sleep = (ms: number, signal: AbortSignal | undefined): Promise<void> => {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', done);
			resolve();
		};

		const timer = setTimeout(done, signal?.aborted ? 0 : ms);
		signal?.addEventListener('abort', done);
	});
};
