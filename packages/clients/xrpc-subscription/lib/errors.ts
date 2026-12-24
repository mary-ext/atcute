/** thrown when the server sends an error frame */
export class SubscriptionError extends Error {
	override readonly name = 'SubscriptionError';

	/** error name, e.g. `FutureCursor` */
	readonly error: string;

	/**
	 * creates a subscription error
	 *
	 * @param error error name
	 * @param message error description
	 */
	constructor(error: string, message?: string) {
		super(message ?? error);

		this.error = error;
	}
}

/**
 * reason for a protocol error
 *
 * - `invalid_frame`: malformed frame
 * - `sequence_reset`: messages resumed from before the requested cursor
 */
export type ProtocolErrorReason = 'invalid_frame' | 'sequence_reset';

/** thrown when the server violates the event stream protocol */
export class ProtocolError extends Error {
	override readonly name = 'ProtocolError';

	/** reason for the error */
	readonly reason: ProtocolErrorReason;

	/**
	 * creates a protocol error
	 *
	 * @param reason reason for the error
	 * @param message error description
	 * @param options optional error cause
	 */
	constructor(reason: ProtocolErrorReason, message: string, options?: ErrorOptions) {
		super(message, options);

		this.reason = reason;
	}
}
