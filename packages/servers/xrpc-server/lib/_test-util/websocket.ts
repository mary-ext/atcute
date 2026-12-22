import type { XRPCRouter } from '../main/router.ts';
import type { WebSocketAdapter, WebSocketConnection } from '../main/types/websocket.ts';

type FrameData = string | Uint8Array;

export interface MockSession {
	/** subprotocol echoed to the client */
	protocol: string | undefined;
	/** frames sent so far */
	frames: FrameData[];
	/** resolves with the code and reason the connection was closed with, by either side */
	closed: Promise<{ code: number; reason: string }>;
	/** closes the connection from the client's side */
	disconnect(): void;
}

export interface MockWebSocketOptions {
	send?: (data: FrameData, disconnect: () => void) => void | Promise<void>;
	drain?: (disconnect: () => void) => void | Promise<void>;
}

/** WebSocket adapter which runs subscriptions in memory */
export const createMockWebSocket = (options: MockWebSocketOptions = {}) => {
	const upgrades: { handler: (ws: WebSocketConnection) => void; protocol: string | undefined }[] = [];

	const adapter: WebSocketAdapter = {
		upgrade(_request, handler, upgradeOptions) {
			upgrades.push({ handler: (ws) => void handler(ws), protocol: upgradeOptions?.protocol });
			return new Response(null);
		},
	};

	const subscribe = async (
		router: XRPCRouter,
		path: string,
		init: { connection?: string; protocols?: string[]; signal?: AbortSignal } = {},
	): Promise<MockSession> => {
		const headers = new Headers({ upgrade: 'websocket', connection: init.connection ?? 'upgrade' });
		if (init.protocols !== undefined) {
			headers.set('sec-websocket-protocol', init.protocols.join(', '));
		}

		const request = new Request(new URL(path, 'http://localhost'), { headers, signal: init.signal });
		const response = await router.fetch(request);

		const upgraded = upgrades.pop();
		if (upgraded === undefined) {
			throw new Error(`expected an upgrade, got ${response.status}: ${await response.text()}`);
		}

		const { handler, protocol } = upgraded;
		const frames: FrameData[] = [];
		const closed = Promise.withResolvers<{ code: number; reason: string }>();
		const controller = new AbortController();

		const close = (code = 1000, reason = '') => {
			controller.abort();
			closed.resolve({ code, reason });
		};

		handler({
			signal: controller.signal,
			send(data) {
				frames.push(data);
				return options.send?.(data, close);
			},
			drain() {
				return options.drain?.(close);
			},
			close,
		});

		return { protocol, frames, closed: closed.promise, disconnect: () => close() };
	};

	return { adapter, subscribe };
};
