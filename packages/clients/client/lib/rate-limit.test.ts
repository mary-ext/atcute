import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FetchHandler } from './fetch-handler.ts';
import { type RetryFetchHandlerOptions, parseRateLimitHeaders, retryFetchHandler } from './rate-limit.ts';

const NOW = 1_700_000_000;

const rateLimitHeaders = (reset: number) => ({
	'ratelimit-limit': '3000',
	'ratelimit-remaining': '0',
	'ratelimit-reset': String(reset),
});

describe('parseRateLimitHeaders()', () => {
	it('parses well-formed headers', () => {
		const headers = new Headers(rateLimitHeaders(NOW));
		const expected = { limit: 3000, remaining: 0, reset: new Date(NOW * 1000), policy: null };

		expect(parseRateLimitHeaders(headers)).toEqual(expected);

		headers.set('ratelimit-policy', '3000;w=300');
		expect(parseRateLimitHeaders(headers)).toEqual({ ...expected, policy: '3000;w=300' });
	});

	it.each(Object.keys(rateLimitHeaders(NOW)))('returns null when %s is missing or malformed', (name) => {
		const headers = new Headers(rateLimitHeaders(NOW));

		headers.set(name, 'lots');
		expect(parseRateLimitHeaders(headers)).toBe(null);

		headers.delete(name);
		expect(parseRateLimitHeaders(headers)).toBe(null);
	});
});

const respond = (status: number, headers?: Record<string, string>) => new Response('', { status, headers });

const shouldRetry = (response: Response) => response.status === 503;

describe('retryFetchHandler()', () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: NOW * 1000 });
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** sends a request, letting time pass until it settles; gives the status, retry delays and request count */
	const send = async (
		responses: (() => Response)[],
		options?: Omit<RetryFetchHandlerOptions, 'handler'>,
		init: RequestInit = {},
	) => {
		const delays: number[] = [];
		let requests = 0;

		const handler: FetchHandler = async () => {
			return responses[Math.min(requests++, responses.length - 1)]!();
		};

		const promise = retryFetchHandler({
			handler,
			onRetry: (_response, attempt, delay) => {
				expect(attempt).toBe(delays.length);
				delays.push(delay);
			},
			...options,
		})('/xrpc/com.example.method', init);

		await vi.runAllTimersAsync();

		const elapsed = Date.now() - NOW * 1000;
		return { status: (await promise).status, delays, elapsed, requests };
	};

	it('does not retry successful responses', async () => {
		await expect(send([() => respond(200)])).resolves.toMatchObject({ status: 200, requests: 1 });
	});

	it('retries until a response succeeds, waiting as told each time', async () => {
		const result = await send([
			() => respond(429, { 'retry-after': '2' }),
			() => respond(429, { 'retry-after': new Date((NOW + 5) * 1000).toUTCString() }),
			() => respond(429, rateLimitHeaders(NOW + 9)),
			() => respond(200),
		]);

		expect(result).toEqual({ status: 200, delays: [2_000, 3_000, 4_000], elapsed: 9_000, requests: 4 });
	});

	it('prefers Retry-After over RateLimit-Reset', async () => {
		const result = await send([
			() => respond(429, { 'retry-after': '2', ...rateLimitHeaders(NOW + 9) }),
			() => respond(200),
		]);

		expect(result.delays).toEqual([2_000]);
	});

	it('gives up after maxRetries, returning the last response', async () => {
		const result = await send([() => respond(429, { 'retry-after': '1' })], { maxRetries: 2 });

		expect(result).toMatchObject({ status: 429, requests: 3 });
	});

	it.each([
		['Retry-After', { 'retry-after': '61' }],
		['RateLimit-Reset', rateLimitHeaders(NOW + 61)],
	])('gives up when %s asks to wait longer than maxDelay', async (_name, headers) => {
		const result = await send([() => respond(429, headers)], { maxDelay: 60_000 });

		expect(result).toMatchObject({ status: 429, requests: 1, elapsed: 0 });
	});

	it('backs off exponentially with jitter, up to maxDelay, when not told how long to wait', async () => {
		vi.spyOn(Math, 'random').mockReturnValue(0.5);

		const result = await send([() => respond(429)], { fallbackDelay: 1_000, maxDelay: 3_000 });

		expect(result.delays).toEqual([500, 1_000, 1_500]);
	});

	it('only retries when told how long to wait if fallbackDelay is null', async () => {
		const options = { fallbackDelay: null };

		await expect(send([() => respond(429)], options)).resolves.toMatchObject({ status: 429, requests: 1 });
		await expect(
			send([() => respond(429, { 'retry-after': '1' }), () => respond(200)], options),
		).resolves.toMatchObject({ status: 200, requests: 2 });
	});

	it('does not retry requests with a streamed body', async () => {
		const result = await send([() => respond(429, { 'retry-after': '0' })], undefined, {
			body: new ReadableStream(),
		});

		expect(result).toMatchObject({ status: 429, requests: 1 });
	});

	it('honors a custom shouldRetry predicate', async () => {
		await expect(
			send([() => respond(503, { 'retry-after': '0' }), () => respond(429)], { shouldRetry }),
		).resolves.toMatchObject({ status: 429, requests: 2 });
	});

	it('stops waiting when the signal aborts', async () => {
		const handler = vi.fn<FetchHandler>(async () => respond(429, { 'retry-after': '30' }));
		const controller = new AbortController();
		const reason = new Error('aborted');

		const promise = retryFetchHandler({ handler })('/', { signal: controller.signal });
		const settled = expect(promise).rejects.toBe(reason);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(vi.getTimerCount()).toBe(1);

		controller.abort(reason);
		await settled;

		expect(vi.getTimerCount()).toBe(0);
		expect(handler).toHaveBeenCalledTimes(1);
	});
});
