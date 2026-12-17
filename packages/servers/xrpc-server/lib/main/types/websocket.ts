import type { Promisable } from '../../types/misc.ts';

export interface WebSocketConnection {
	signal: AbortSignal;
	/**
	 * sends an encoded frame over the WebSocket connection.
	 *
	 * @param data binary (`Uint8Array`) or text (`string`) frame payload
	 */
	send(data: string | Uint8Array): void | Promise<void>;
	/**
	 * backpressure hook invoked by the router after every frame it sends. adapters that can observe the
	 * outgoing send buffer (Node `ws`, Bun, Deno) should resolve only once the buffer has drained below a
	 * healthy threshold. adapters without that visibility (e.g. Cloudflare Workers) should return
	 * synchronously.
	 */
	drain(): void | Promise<void>;
	close(code?: number, reason?: string): void;
}

/** options passed to {@link WebSocketAdapter.upgrade} */
export interface WebSocketUpgradeOptions {
	/**
	 * negotiated subprotocol to echo in the `Sec-WebSocket-Protocol` response header. omitted when nothing
	 * matched, in which case the adapter must not echo a subprotocol header.
	 */
	protocol?: string;
}

export interface WebSocketAdapter {
	upgrade(
		request: Request,
		handler: (ws: WebSocketConnection) => Promisable<void>,
		options?: WebSocketUpgradeOptions,
	): Promisable<Response | undefined>;
}
