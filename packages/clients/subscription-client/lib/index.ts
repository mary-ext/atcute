export {
	type Awaitable,
	type Backoff,
	ConnectionError,
	type ConnectionErrorReason,
	type WebSocketConstructor,
	type WebSocketLike,
} from '@atcute/util-ws';

export { ProtocolError, SubscriptionError } from './errors.ts';
export { subscribe } from './subscribe.ts';
export type {
	Interruption,
	InterruptionError,
	MessageOf,
	Namespaced,
	ParamsOf,
	RecoveryInfo,
	SubscribeOptions,
	Subscription,
} from './types.ts';
