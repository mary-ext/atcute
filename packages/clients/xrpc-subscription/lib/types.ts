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

/** extracts the cursor type from a subscription schema, `never` if it has none */
export type CursorOf<T> = ParamsOf<T> extends { cursor?: infer TCursor } ? NonNullable<TCursor> : never;

/** error that interrupts a subscription */
export type InterruptionError = ConnectionError | ProtocolError | SubscriptionError;

/** context for recovering from an interruption */
export interface RecoveryInfo {
	/** number of consecutive failed connections before this one */
	attempt: number;
}

/** upcoming reconnection */
export interface Interruption extends RecoveryInfo {
	/** delay before reconnecting in milliseconds */
	delay: number;
}

/** whether to reconnect, optionally from a different cursor. an `undefined` cursor starts from the live tip */
export type Recovery<TCursor> =
	| boolean
	| ([TCursor] extends [never] ? never : { cursor: TCursor | undefined });

type ParamsWithoutCursor<T> = Omit<ParamsOf<T>, 'cursor'>;

type ParamsOption<T> =
	{} extends ParamsWithoutCursor<T>
		? {
				/** query parameters, or a function called on every connection attempt */
				params?: ParamsWithoutCursor<T> | (() => Awaitable<ParamsWithoutCursor<T>>);
			}
		: {
				/** query parameters, or a function called on every connection attempt */
				params: ParamsWithoutCursor<T> | (() => Awaitable<ParamsWithoutCursor<T>>);
			};

interface CursorOfOption<T> {
	/**
	 * gets the cursor of a message, `undefined` if it has none. cursors must be in ascending order.
	 *
	 * defaults to `seq` if the lexicon has an integer cursor
	 */
	cursorOf: (message: MessageOf<T>) => CursorOf<T> | undefined;
}

type CursorOptions<T> = [CursorOf<T>] extends [never]
	? {}
	: {
			/** last processed cursor, starts from the live tip if omitted */
			cursor?: CursorOf<T>;
		} & ([CursorOf<T>] extends [number] ? Partial<CursorOfOption<T>> : CursorOfOption<T>);

/** options shared by all subscriptions */
interface BaseOptions<T> extends Pick<
	WebSocketOptions,
	'WebSocket' | 'backoff' | 'connectTimeout' | 'headers' | 'idleTimeout' | 'maxBufferedBytes' | 'signal'
> {
	/** service URL, or a function called on every connection attempt */
	service: string | (() => Awaitable<string>);

	/** subprotocol to request, defaults to the one declared in the lexicon */
	subprotocol?: XRPCSubprotocol;

	/**
	 * decides whether to reconnect after an interruption, return `undefined` for the default behavior.
	 *
	 * by default, reconnects after connection errors and `ConsumerTooSlow`. if the lexicon has no cursor, only
	 * connection errors before the first message are retried.
	 */
	recover?: (error: InterruptionError, info: RecoveryInfo) => Awaitable<Recovery<CursorOf<T>> | undefined>;

	/** called when connected */
	onOpen?: () => void;
	/** called before reconnecting */
	onInterrupt?: (error: InterruptionError, info: Interruption) => void;
	/** called when a message fails validation and is skipped */
	onInvalidMessage?: (error: ValidationError, message: unknown) => void;
}

/** options for subscribing */
export type SubscribeOptions<T extends XRPCSubscriptionMetadata> = BaseOptions<T> &
	ParamsOption<T> &
	CursorOptions<T>;
