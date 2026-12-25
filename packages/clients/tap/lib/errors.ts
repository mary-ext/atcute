import * as v from 'valibot';

const errorSchema = v.object({ message: v.string() });

/** thrown when Tap rejects a request, or returns an unexpected response */
export class TapError extends Error {
	override readonly name = 'TapError';

	/** HTTP status code */
	readonly status: number;

	/**
	 * creates a Tap error
	 *
	 * @param status HTTP status code
	 * @param message error description
	 * @param options error cause
	 */
	constructor(status: number, message: string, options?: ErrorOptions) {
		super(message, options);

		this.status = status;
	}
}

/**
 * gets the description of an error response
 *
 * @param response response with an error status
 * @returns message from the response body, or its status
 */
export const readErrorMessage = async (response: Response): Promise<string> => {
	const fallback = `${response.status} ${response.statusText}`.trim();

	try {
		const body: unknown = await response.json();

		if (v.is(errorSchema, body)) {
			return body.message;
		}
	} catch {
		// not JSON
	}

	return fallback;
};
