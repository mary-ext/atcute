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

/** thrown when the server sends a malformed frame */
export class ProtocolError extends Error {
	override readonly name = 'ProtocolError';
}
