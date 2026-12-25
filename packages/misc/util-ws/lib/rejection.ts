import { ConnectionError } from './errors.ts';
import type { Awaitable } from './types.ts';

/** time to wait for a response, in milliseconds */
const TIMEOUT = 5_000;

export interface RejectionOptions {
	fetch: typeof globalThis.fetch;
	headers: Record<string, string> | undefined;
	mapRejection: (response: Response) => Awaitable<unknown>;
	signal: AbortSignal | undefined;
}

/**
 * checks if a connection could've been rejected by the server
 *
 * @param error error of a connection that wasn't established
 * @returns whether it's worth asking the server
 */
export const isRejection = (error: unknown): boolean => {
	return error instanceof ConnectionError && error.reason !== 'timeout';
};

/**
 * finds out why the server rejected a connection by requesting the same URL over HTTP
 *
 * @param url WebSocket URL
 * @param options rejection options
 * @returns error from `mapRejection`, or `undefined` if there's none
 */
export const getRejection = async (
	url: string,
	{ fetch, headers, mapRejection, signal }: RejectionOptions,
): Promise<unknown> => {
	const timeout = AbortSignal.timeout(TIMEOUT);

	try {
		const response = await fetch(url.replace(/^ws/, 'http'), {
			headers,
			signal: signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout,
		});

		const error = await mapRejection(response);

		if (!response.bodyUsed) {
			await response.body?.cancel();
		}

		return error;
	} catch {
		// unreachable, or not a response that `mapRejection` expects. let it be retried
	}
};
