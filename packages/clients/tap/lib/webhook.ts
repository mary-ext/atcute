import type { Awaitable } from '@atcute/util-ws';

import { verifyAuthHeader } from './auth.ts';
import { type CollectionFilter, type EventFor, parseCollections } from './collections.ts';
import type { FailureDecision } from './consumer.ts';
import type { SkippedEvent } from './events.ts';
import { readMessage } from './messages.ts';

/** options for creating a webhook handler */
export interface WebhookOptions<TFilter extends CollectionFilter = CollectionFilter> {
	/** admin password, or `null` to accept unauthenticated requests */
	adminPassword: string | null;

	/** collections to receive records for, others are skipped. defaults to all */
	collections?: readonly TFilter[];

	/** handles an event, acknowledged once it returns. events can be redelivered */
	handle: (event: EventFor<TFilter>) => Awaitable<unknown>;
	/** called when `handle` throws, return `skip` to acknowledge the event instead of having Tap retry */
	onError?: (error: unknown, info: { event: EventFor<TFilter> }) => Awaitable<FailureDecision>;

	/** called before acknowledging a skipped event */
	onSkip?: (skipped: SkippedEvent) => Awaitable<unknown>;
}

/**
 * creates a handler for webhook requests from Tap
 *
 * errors thrown by `onError` and `onSkip` are passed on to the caller.
 *
 * @param options webhook options
 * @returns function that handles a request
 * @throws {RangeError} if there are no collections
 * @throws {TypeError} if the password is missing, or a collection is invalid
 */
export const createWebhookHandler = <const TFilter extends CollectionFilter = string>(
	options: WebhookOptions<TFilter>,
): ((request: Request) => Promise<Response>) => {
	const { adminPassword, collections: filters, handle, onError, onSkip } = options;

	if (adminPassword === undefined || adminPassword === '') {
		// easily caused by a missing environment variable
		throw new TypeError(`expected an admin password, use null to accept unauthenticated requests`);
	}

	const collections = parseCollections(filters);

	return async (request) => {
		if (request.method !== 'POST') {
			return new Response(null, { status: 405, headers: { allow: 'POST' } });
		}
		if (
			adminPassword !== null &&
			!(await verifyAuthHeader(request.headers.get('authorization'), adminPassword))
		) {
			return new Response(null, { status: 401 });
		}

		const result = readMessage(await request.text(), collections);

		if (!result.ok) {
			// Tap retries anything that isn't successful, which blocks the repository
			await onSkip?.(result.skipped);
			return new Response(null, { status: 200 });
		}

		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- events are checked against the filters
		const event = result.event as EventFor<TFilter>;

		try {
			await handle(event);
		} catch (err) {
			const decision = await onError?.(err, { event });

			if (decision !== 'skip') {
				return new Response(null, { status: 500 });
			}
		}

		return new Response(null, { status: 200 });
	};
};
