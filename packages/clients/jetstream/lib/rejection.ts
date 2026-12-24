import { SubscriptionError } from '@atcute/xrpc-subscription';

const TIMEOUT = 5_000;

/**
 * gets the reason for a rejected WebSocket upgrade, which isn't exposed by WebSocket clients. this only works
 * for Jetstream, other services also reject valid requests that aren't upgrades.
 *
 * @param url WebSocket URL
 * @param signal signal to stop looking
 * @returns error from the server, or `undefined` if the request is valid
 */
export const getRejection = async (
	url: string,
	signal: AbortSignal,
): Promise<SubscriptionError | undefined> => {
	try {
		const response = await fetch(url.replace(/^ws/, 'http'), {
			signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
		});

		if (response.status === 400) {
			const body: unknown = await response.json();

			if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') {
				const message = 'message' in body && typeof body.message === 'string' ? body.message : undefined;
				return new SubscriptionError(body.error, message);
			}

			return;
		}

		await response.body?.cancel();

		if (response.status === 414) {
			return new SubscriptionError('InvalidRequest', `filters are too long for the server`);
		}
	} catch {
		// unreachable, let it be retried
	}
};
