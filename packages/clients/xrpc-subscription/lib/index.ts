export {
	type Awaitable,
	type Backoff,
	ConnectionError,
	type ConnectionErrorReason,
	type WebSocketConstructor,
	type WebSocketLike,
} from '@atcute/util-ws';

export { ProtocolError, type ProtocolErrorReason, SubscriptionError } from './errors.ts';
export { subscribe } from './subscribe.ts';
export type {
	CursorOf,
	Interruption,
	InterruptionError,
	MessageOf,
	Namespaced,
	ParamsOf,
	Recovery,
	RecoveryInfo,
	SubscribeOptions,
} from './types.ts';
