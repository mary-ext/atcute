import { SubscriptionError } from '@atcute/subscription-client';

/**
 * gets the reason for a rejected connection. this only works for Jetstream, other services also reject valid
 * requests that aren't upgrades.
 *
 * @param response response to a regular request
 * @returns error from the server, or `undefined` if the request is valid
 */
export const mapRejection = async (response: Response): Promise<SubscriptionError | undefined> => {
	switch (response.status) {
		case 400: {
			const body: unknown = await response.json();

			if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') {
				const message = 'message' in body && typeof body.message === 'string' ? body.message : undefined;
				return new SubscriptionError(body.error, message);
			}

			return;
		}
		case 414: {
			return new SubscriptionError('InvalidRequest', `filters are too long for the server`);
		}
	}
};
