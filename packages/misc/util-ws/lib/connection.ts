import { ConnectionError } from './errors.ts';
import type { WebSocketConstructor, WebSocketLike } from './types.ts';

export type Frame = string | Uint8Array<ArrayBuffer>;

export interface ConnectionOptions {
	WebSocket: WebSocketConstructor;
	protocols: string[];
	headers: Record<string, string> | undefined;
	connectTimeout: number;
	idleTimeout: number | (() => number);
	maxBufferedBytes: number;
	pingInterval: number | undefined;
	signal: AbortSignal | undefined;
	onOpen: (socket: WebSocketLike) => void;
}

const CONNECTING = 0;
const CLOSED = 3;

/** time to wait for the closing handshake, in milliseconds */
const CLOSE_TIMEOUT = 1_000;

/**
 * opens a single connection. buffered frames are yielded before throwing.
 *
 * @param url WebSocket URL
 * @param options connection options
 * @returns received frames
 * @throws {ConnectionError} if the connection fails or closes
 * @throws the abort reason
 */
export const connect = async function* (
	url: string,
	options: ConnectionOptions,
): AsyncGenerator<Frame, never, void> {
	const { connectTimeout, headers, idleTimeout, maxBufferedBytes, onOpen, pingInterval, protocols, signal } =
		options;

	signal?.throwIfAborted();

	// Node.js and Bun read headers from the second argument, `ws` from the third
	const socket =
		headers !== undefined
			? new options.WebSocket(url, { headers, protocols }, { headers })
			: new options.WebSocket(url, protocols);

	socket.binaryType = 'arraybuffer';

	const closed = Promise.withResolvers<void>();

	let queue: { frame: Frame; size: number }[] = [];
	let head = 0;
	let bufferedBytes = 0;
	let paused = false;

	let ended: { error: unknown } | undefined;
	let wake: (() => void) | undefined;
	let pingTimer: ReturnType<typeof setInterval> | undefined;

	const end = (error: unknown) => {
		ended ??= { error };
		wake?.();
	};

	const close = () => {
		if (paused) {
			// the closing handshake has to be read
			paused = false;
			socket.resume!();
		}

		socket.close();
	};

	const abort = () => {
		queue = [];
		head = 0;
		ended = { error: signal!.reason };
		wake?.();
		close();
	};

	signal?.addEventListener('abort', abort);

	socket.onopen = () => {
		// switch over to the idle timeout
		wake?.();

		if (pingInterval !== undefined && socket.ping !== undefined) {
			// restarts the idle timeout
			const onPong = () => wake?.();

			if (socket.on !== undefined) {
				socket.on('pong', onPong);
			} else {
				socket.addEventListener?.('pong', onPong);
			}

			pingTimer = setInterval(() => socket.ping!(), pingInterval);
		}

		onOpen(socket);
	};

	socket.onmessage = ({ data }: { data: string | ArrayBuffer }) => {
		// frames after an overflow would leave a gap
		if (ended !== undefined) {
			return;
		}

		const isText = typeof data === 'string';
		// overestimates text, but avoids encoding it
		const size = isText ? data.length * 2 : data.byteLength;

		queue.push({ frame: isText ? data : new Uint8Array(data), size });
		bufferedBytes += size;

		// always accept a single frame, it'd never get through otherwise
		if (bufferedBytes > maxBufferedBytes && queue.length - head > 1 && !paused) {
			if (socket.pause !== undefined && socket.resume !== undefined) {
				paused = true;
				socket.pause();
			} else {
				end(new ConnectionError('overflow', `consumer is too slow; buffered=${bufferedBytes}`));
				close();
			}
		}

		wake?.();
	};

	socket.onerror = (event: { message?: string; error?: unknown }) => {
		end(new ConnectionError('failed', event.message || `connection failed`, { cause: event.error }));
	};

	socket.onclose = ({ code, reason }: { code: number; reason: string }) => {
		closed.resolve();
		end(new ConnectionError('closed', `connection closed; code=${code}; reason=${reason}`, { code }));
	};

	try {
		while (true) {
			const item = queue[head];

			if (item !== undefined) {
				head++;
				bufferedBytes -= item.size;

				// remove in batches, each removal shifts the whole queue
				if (head === queue.length || head === 1_024) {
					queue.splice(0, head);
					head = 0;
				}

				if (paused && bufferedBytes <= maxBufferedBytes / 2) {
					paused = false;
					socket.resume!();
				}

				yield item.frame;
				continue;
			}

			if (ended !== undefined) {
				throw ended.error;
			}

			// only runs while waiting for frames, so slow consumers don't trigger it
			const isConnecting = socket.readyState === CONNECTING;
			const idleLimit = typeof idleTimeout === 'function' ? idleTimeout() : idleTimeout;

			const timer = setTimeout(
				() => {
					end(
						isConnecting
							? new ConnectionError('timeout', `connection timed out; timeout=${connectTimeout}`)
							: new ConnectionError('idle', `connection went idle; timeout=${idleLimit}`),
					);
				},
				isConnecting ? connectTimeout : idleLimit,
			);

			await new Promise<void>((resolve) => (wake = resolve));

			wake = undefined;
			clearTimeout(timer);
		}
	} finally {
		signal?.removeEventListener('abort', abort);
		clearInterval(pingTimer);

		socket.onopen = null;
		socket.onmessage = null;

		if (socket.readyState !== CLOSED) {
			close();

			const timer = setTimeout(() => {
				socket.terminate?.();
				closed.resolve();
			}, CLOSE_TIMEOUT);

			await closed.promise;
			clearTimeout(timer);
		}
	}
};
