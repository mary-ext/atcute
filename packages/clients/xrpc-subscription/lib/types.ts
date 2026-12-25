// oxlint-disable typescript/no-explicit-any

import type {
	BaseSchema,
	InferInput,
	InferOutput,
	ValidationError,
	XRPCSubprotocol,
	XRPCSubscriptionMetadata,
} from '@atcute/lexicons/validations';
import type { Awaitable, ConnectionError, WebSocketOptions } from '@atcute/util-ws';

import type { ProtocolError, SubscriptionError } from './errors.ts';

/** generated lexicon module */
export type Namespaced<T> = { mainSchema: T };

/** extracts the params type from a subscription schema */
export type ParamsOf<T> =
	T extends XRPCSubscriptionMetadata<infer TParams, any, any>
		? TParams extends BaseSchema
			? InferInput<TParams>
			: {}
		: never;

/** extracts the message type from a subscription schema */
export type MessageOf<T> =
	T extends XRPCSubscriptionMetadata<any, infer TMessage, any>
		? TMessage extends BaseSchema
			? InferOutput<TMessage>
			: unknown
		: never;

/** error that interrupts a subscription */
export type InterruptionError = ConnectionError | ProtocolError | SubscriptionError;

/** context for handling an interruption */
export interface RecoveryInfo {
	/** number of consecutive failed connections before this one */
	attempt: number;
	/** connection URL, `undefined` if it couldn't be prepared */
	url: string | undefined;
	/** whether the connection was established */
	connected: boolean;
	/** aborted when the connection is replaced or closed while still handling the interruption */
	signal: AbortSignal;
}

/** upcoming reconnection */
export interface Interruption extends Omit<RecoveryInfo, 'signal'> {
	/** delay before reconnecting in milliseconds */
	delay: number;
}

/** XRPC subscription, can only be iterated on once */
export interface Subscription<TMessage> extends AsyncIterableIterator<TMessage, void, void> {
	/** replaces the connection once the current message is processed, call this after changing `params` */
	reconnect(): void;

	/**
	 * ends the subscription, along with any pending read
	 *
	 * @returns promise that resolves once disconnected
	 */
	close(): Promise<void>;

	/** same as {@link Subscription.close} */
	return(): Promise<IteratorReturnResult<void>>;
	[Symbol.asyncDispose](): Promise<void>;
	[Symbol.asyncIterator](): Subscription<TMessage>;
}

type ParamsOption<T> =
	{} extends ParamsOf<T>
		? {
				/** query parameters, or a function called on every connection attempt */
				params?: ParamsOf<T> | (() => Awaitable<ParamsOf<T>>);
			}
		: {
				/** query parameters, or a function called on every connection attempt */
				params: ParamsOf<T> | (() => Awaitable<ParamsOf<T>>);
			};

/** options shared by all subscriptions */
interface BaseOptions extends Pick<
	WebSocketOptions,
	'WebSocket' | 'backoff' | 'connectTimeout' | 'headers' | 'idleTimeout' | 'maxBufferedBytes' | 'signal'
> {
	/** service URL, or a function called on every connection attempt */
	service: string | (() => Awaitable<string>);

	/** subprotocol to request, defaults to the one declared in the lexicon */
	subprotocol?: XRPCSubprotocol;

	/**
	 * gets the error for a rejected connection, which otherwise looks the same as a network error. called with
	 * the response to a regular request for the same URL, return `undefined` if it doesn't tell
	 */
	mapRejection?: (response: Response) => Awaitable<InterruptionError | undefined>;

	/**
	 * decides whether to reconnect after an interruption, return `undefined` for the default behavior.
	 *
	 * by default, reconnects after connection errors and `ConsumerTooSlow`. if the lexicon has no cursor, only
	 * connection errors before the first message are retried.
	 */
	recover?: (error: InterruptionError, info: RecoveryInfo) => Awaitable<boolean | undefined>;

	/** called when connected */
	onOpen?: () => void;
	/** called before reconnecting */
	onInterrupt?: (error: InterruptionError, info: Interruption) => void;
	/** called when a message fails validation and is skipped */
	onInvalidMessage?: (error: ValidationError, message: unknown) => void;
}

/** options for subscribing */
export type SubscribeOptions<T extends XRPCSubscriptionMetadata> = BaseOptions & ParamsOption<T>;
