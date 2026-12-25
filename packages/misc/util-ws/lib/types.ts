// oxlint-disable typescript/no-explicit-any -- event types differ between implementations

/** value or a promise of it */
export type Awaitable<T> = T | PromiseLike<T>;

/** subset of the WebSocket interface */
export interface WebSocketLike {
	readonly readyState: number;
	binaryType: any;

	onopen: ((event: any) => any) | null;
	onmessage: ((event: any) => any) | null;
	onerror: ((event: any) => any) | null;
	onclose: ((event: any) => any) | null;

	send(data: any): void;
	close(code?: number, reason?: string): void;

	/** pauses reading, supported by `ws` and Bun */
	pause?(): void;
	/** resumes reading */
	resume?(): void;
	/** closes without a handshake, supported by `ws` and Bun */
	terminate?(): void;

	/** sends a ping, supported by `ws` and Bun */
	ping?(): void;
	/** adds a listener, the only way to receive pongs from `ws` */
	on?(type: 'pong', listener: () => void): unknown;
	/** adds a listener, the only way to receive pongs from Bun */
	addEventListener?(type: any, listener: () => void): void;
}

/** WebSocket constructor, e.g. `globalThis.WebSocket` or from the `ws` package */
export type WebSocketConstructor = new (url: string, protocols?: any, options?: any) => WebSocketLike;
