/**
 * reason for a connection error
 *
 * - `closed`: closed by the server
 * - `failed`: failed to connect, or a network error
 * - `timeout`: exceeded `connectTimeout`
 * - `idle`: exceeded `idleTimeout`
 * - `overflow`: exceeded `maxBufferedBytes` on a socket that can't be paused
 */
export type ConnectionErrorReason = 'closed' | 'failed' | 'timeout' | 'idle' | 'overflow';

/** thrown when a connection fails or closes */
export class ConnectionError extends Error {
	override readonly name = 'ConnectionError';

	/** reason for the error */
	readonly reason: ConnectionErrorReason;
	/** WebSocket close code, if `reason` is `closed` */
	readonly code: number | undefined;

	/**
	 * creates a connection error
	 *
	 * @param reason reason for the error
	 * @param message error description
	 * @param options close code and error cause
	 */
	constructor(reason: ConnectionErrorReason, message: string, options?: ErrorOptions & { code?: number }) {
		super(message, options);

		this.reason = reason;
		this.code = options?.code;
	}
}
