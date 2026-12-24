import { ValidationError, type XRPCSubscriptionMetadata, parse } from '@atcute/lexicons/validations';
import { ConnectionError, type Frame, type ReconnectInfo, websocket } from '@atcute/util-ws';

import { ProtocolError, SubscriptionError } from './errors.ts';
import { type DecodedFrame, createFrameDecoder } from './frame-decoder.ts';
import type {
	InterruptionError,
	MessageOf,
	Namespaced,
	RecoveryInfo,
	SubscribeOptions,
	Subscription,
} from './types.ts';

/** aborts the current connection to open another one */
const RECONNECT = Symbol('reconnect');
/** aborts the current connection to finish iteration */
const CLOSE = Symbol('close');

/**
 * subscribes to an XRPC subscription
 *
 * messages are considered processed once the next one is requested. reconnections wait until all received
 * ones are, so `params` can return the latest cursor. iteration ends on a normal close if the lexicon has no
 * cursor, and throws:
 *
 * - `ConnectionError` if the connection is lost and can't be resumed
 * - `SubscriptionError` if the server sends an error frame
 * - `ProtocolError` if a frame is malformed
 * - the abort reason
 *
 * @param schema subscription schema, or a namespace containing `mainSchema`
 * @param options subscription options
 * @returns validated messages
 * @throws {TypeError} if the service URL is invalid
 */
export const subscribe = <TSchema extends XRPCSubscriptionMetadata>(
	schema: TSchema | Namespaced<TSchema>,
	options: SubscribeOptions<TSchema>,
): Subscription<MessageOf<TSchema>> => {
	const metadata: XRPCSubscriptionMetadata = 'mainSchema' in schema ? schema.mainSchema : schema;

	const {
		mapError,
		onInterrupt,
		onInvalidMessage,
		onOpen,
		params,
		recover,
		service,
		signal,
		subprotocol = metadata.subprotocol,
		...socketOptions
	} = options;

	const decodeFrame = createFrameDecoder({
		nsid: metadata.nsid,
		subprotocol: subprotocol ?? 'xrpc.v0.cbor',
	});

	const messageTypes = getMessageTypes(metadata);
	const hasCursor = metadata.params !== null && 'cursor' in metadata.params.shape;

	if (typeof service === 'string') {
		// throw early, errors while connecting are retried
		buildUrl(service, metadata, {});
	}

	/** current connection, along with its retries */
	let connection: AbortController | undefined;
	let connectionUrl: string | undefined;

	let closed = false;

	/** @returns the message, `undefined` if it should be skipped */
	const receive = (data: Frame): Record<string, unknown> | undefined => {
		let frame: DecodedFrame;
		try {
			frame = decodeFrame(data);
		} catch (err) {
			throw new ProtocolError(`failed to decode frame`, { cause: err });
		}

		switch (frame.type) {
			case 'error': {
				throw new SubscriptionError(frame.error, frame.message);
			}
			case 'unknown': {
				return;
			}
		}

		const { body } = frame;

		if (typeof body.$type === 'string' && messageTypes?.has(body.$type) === false) {
			return;
		}

		if (metadata.message === null) {
			return body;
		}

		try {
			return parse(metadata.message, body);
		} catch (err) {
			if (!(err instanceof ValidationError)) {
				throw err;
			}

			onInvalidMessage?.(err, body);
		}
	};

	const connect = (connectionSignal: AbortSignal) => {
		const getInfo = ({ attempt, connected }: ReconnectInfo): RecoveryInfo => {
			return { attempt, url: connectionUrl, connected, signal: connectionSignal };
		};

		return websocket(
			async () => {
				connectionUrl = undefined;

				const [currentService, currentParams] = await Promise.all([
					typeof service === 'function' ? service() : service,
					typeof params === 'function' ? params() : params,
				]);

				const url = buildUrl(currentService, metadata, currentParams);

				// might've been replaced in the meantime
				connectionSignal.throwIfAborted();
				connectionUrl = url;

				return url;
			},
			{
				...socketOptions,
				protocols: subprotocol !== undefined ? [subprotocol] : undefined,
				signal: connectionSignal,
				mapError: (error, info) => {
					return mapError !== undefined && isInterruption(error) ? mapError(error, getInfo(info)) : error;
				},
				shouldReconnect: async (error, info) => {
					if (!isInterruption(error)) {
						return false;
					}

					const decision = await recover?.(error, getInfo(info));
					return decision ?? canResume(error, { hasCursor, received: info.received });
				},
				onOpen: () => onOpen?.(),
				onInterrupt: (error, { attempt, connected, delay }) => {
					if (isInterruption(error)) {
						onInterrupt?.(error, { attempt, url: connectionUrl, connected, delay });
					}
				},
			},
		);
	};

	const iterate = async function* (): AsyncGenerator<unknown, void, void> {
		const forwardAbort = () => connection?.abort(signal!.reason);
		signal?.addEventListener('abort', forwardAbort);

		try {
			// repeats for every `reconnect()`
			// oxlint-disable-next-line no-unmodified-loop-condition -- modified by `close()`
			while (!closed) {
				signal?.throwIfAborted();

				connection = new AbortController();
				const frames = connect(connection.signal);

				try {
					let result = await frames.next();

					while (!result.done) {
						let message: Record<string, unknown> | undefined;
						try {
							message = receive(result.value);
						} catch (err) {
							// let `shouldReconnect` decide
							result = await frames.throw(err);
							continue;
						}

						if (message !== undefined) {
							yield message;
						}

						result = await frames.next();
					}

					return;
				} catch (err) {
					if (err !== RECONNECT && err !== CLOSE) {
						throw err;
					}
				} finally {
					await frames.return();
				}
			}
		} finally {
			signal?.removeEventListener('abort', forwardAbort);
			connection = undefined;
		}
	};

	const messages = iterate();

	const subscription: Subscription<unknown> = {
		next() {
			return messages.next();
		},
		async return() {
			await subscription.close();
			return { done: true, value: undefined };
		},
		reconnect() {
			connection?.abort(RECONNECT);
		},
		async close() {
			closed = true;
			// a pending read would hold up `return()`
			connection?.abort(CLOSE);
			await messages.return();
		},
		async [Symbol.asyncDispose]() {
			await subscription.close();
		},
		[Symbol.asyncIterator]() {
			return subscription;
		},
	};

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- messages are validated against the schema
	return subscription as Subscription<MessageOf<TSchema>>;
};

const isInterruption = (error: unknown): error is InterruptionError => {
	return (
		error instanceof ConnectionError || error instanceof SubscriptionError || error instanceof ProtocolError
	);
};

/** whether reconnecting wouldn't lose or repeat messages */
const canResume = (
	error: InterruptionError,
	{ hasCursor, received }: { hasCursor: boolean; received: boolean },
): boolean => {
	switch (error.name) {
		case 'ConnectionError': {
			// normal closes end subscriptions without a cursor
			return hasCursor || (!received && error.code !== 1000);
		}
		case 'SubscriptionError': {
			// other errors would only repeat
			return hasCursor && error.error === 'ConsumerTooSlow';
		}
		case 'ProtocolError': {
			return false;
		}
	}
};

/** @returns known `$type` values, or `undefined` if the message isn't a union */
const getMessageTypes = ({ message }: XRPCSubscriptionMetadata): Set<string> | undefined => {
	if (message?.type !== 'variant') {
		return;
	}

	const types = new Set<string>();

	for (const member of message.members) {
		const { $type } = (member.type === 'record' ? member.object : member).shape;
		const literal = $type.type === 'optional' ? $type.wrapped : $type;

		types.add(literal.expected);
	}

	return types;
};

const buildUrl = (
	service: string,
	{ nsid }: XRPCSubscriptionMetadata,
	params: Record<string, unknown> = {},
): string => {
	const url = new URL(`/xrpc/${nsid}`, service);

	switch (url.protocol) {
		case 'http:': {
			url.protocol = 'ws:';
			break;
		}
		case 'https:': {
			url.protocol = 'wss:';
			break;
		}
	}

	for (const key in params) {
		const value = params[key];

		for (const item of Array.isArray(value) ? value : [value]) {
			if (item !== undefined && item !== null) {
				url.searchParams.append(key, String(item));
			}
		}
	}

	return url.href;
};
