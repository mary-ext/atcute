export { ConnectionError, type ConnectionErrorReason } from './errors.ts';
export type { WebSocketConstructor, WebSocketLike } from './types.ts';
export {
	type Awaitable,
	type Backoff,
	type Frame,
	type Interruption,
	type ReconnectInfo,
	type WebSocketOptions,
	getBackoffDelay,
	websocket,
} from './websocket.ts';
