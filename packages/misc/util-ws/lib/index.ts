export { ConnectionError, type ConnectionErrorReason } from './errors.ts';
export type { Awaitable, WebSocketConstructor, WebSocketLike } from './types.ts';
export {
	type Backoff,
	type Frame,
	type Interruption,
	type ReconnectInfo,
	type WebSocketOptions,
	getBackoffDelay,
	websocket,
} from './websocket.ts';
