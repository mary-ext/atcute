// oxlint-disable typescript/no-explicit-any -- event types differ between implementations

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
}

/** WebSocket constructor, e.g. `globalThis.WebSocket` or from the `ws` package */
export type WebSocketConstructor = new (url: string, protocols?: any, options?: any) => WebSocketLike;
