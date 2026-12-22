import type { AtprotoDid } from '@atcute/lexicons/syntax';

import { describe, expect, it, vi } from 'vitest';

import { AmbiguousHandleError } from '../errors.ts';
import type { HandleResolver } from '../types.ts';

import { CompositeHandleResolver, type CompositeStrategy } from './composite.ts';

const createMethod = () => {
	const { promise, resolve, reject } = Promise.withResolvers<AtprotoDid>();
	return { settle: resolve, fail: reject, run: vi.fn<HandleResolver['resolve']>(() => promise) };
};

const createResolver = (strategy: CompositeStrategy) => {
	const dns = createMethod();
	const http = createMethod();
	const resolver = new CompositeHandleResolver({
		strategy,
		methods: { dns: { resolve: dns.run }, http: { resolve: http.run } },
	});

	return { resolver, dns, http };
};

describe('CompositeHandleResolver', () => {
	const STRATEGIES: CompositeStrategy[] = ['race', 'dns-first', 'http-first', 'both'];

	const DNS_DID = 'did:web:dns.example';
	const HTTP_DID = 'did:web:http.example';

	it.each(STRATEGIES)('uses whichever method succeeds (%s)', async (strategy) => {
		{
			const { resolver, dns, http } = createResolver(strategy);
			const promise = resolver.resolve('zio.sh', { noCache: true });

			dns.fail(new Error('dns'));
			http.settle(HTTP_DID);

			expect(await promise).toBe(HTTP_DID);
			for (const { run } of [dns, http]) {
				expect(run).toHaveBeenCalledExactlyOnceWith('zio.sh', expect.objectContaining({ noCache: true }));
			}
		}

		{
			const { resolver, dns, http } = createResolver(strategy);
			const promise = resolver.resolve('zio.sh');

			http.fail(new Error('http'));
			dns.settle(DNS_DID);

			expect(await promise).toBe(DNS_DID);
		}
	});

	it.each<[strategy: CompositeStrategy, message: string]>([
		// falls back to the method which is still pending when the first one fails
		['race', 'http'],
		['dns-first', 'http'],
		['http-first', 'dns'],
		['both', 'dns'],
	])('throws if both methods fail (%s)', async (strategy, message) => {
		const { resolver, dns, http } = createResolver(strategy);
		const promise = resolver.resolve('zio.sh');

		dns.fail(new Error('dns'));
		http.fail(new Error('http'));

		await expect(promise).rejects.toThrow(message);
	});

	it.each(['dns', 'http'] as const)('takes the first result when racing (%s)', async (winner) => {
		const methods = createResolver('race');
		const loser = winner === 'dns' ? 'http' : 'dns';
		const promise = methods.resolver.resolve('zio.sh');

		methods[winner].settle(DNS_DID);

		expect(await promise).toBe(DNS_DID);
		expect(methods[loser].run.mock.calls[0]![1]!.signal!.aborted).toBe(true);
	});

	it.each([
		['dns-first', 'dns', 'http', DNS_DID],
		['http-first', 'http', 'dns', HTTP_DID],
	] as const)('waits for the preferred method (%s)', async (strategy, preferred, other, expected) => {
		const methods = createResolver(strategy);
		const promise = methods.resolver.resolve('zio.sh');

		methods[other].settle('did:web:other.example');
		await methods[other].run.mock.results[0]!.value;
		methods[preferred].settle(expected);

		expect(await promise).toBe(expected);
		expect(methods[other].run.mock.calls[0]![1]!.signal!.aborted).toBe(true);
	});

	it('requires the methods to agree (both)', async () => {
		{
			const { resolver, dns, http } = createResolver('both');
			dns.settle(DNS_DID);
			http.settle(HTTP_DID);

			await expect(resolver.resolve('zio.sh')).rejects.toThrow(AmbiguousHandleError);
		}

		{
			const { resolver, dns, http } = createResolver('both');
			dns.settle(DNS_DID);
			http.settle(DNS_DID);

			expect(await resolver.resolve('zio.sh')).toBe(DNS_DID);
		}
	});

	it.each(STRATEGIES)('rejects without resolving if already aborted (%s)', async (strategy) => {
		const { resolver, dns, http } = createResolver(strategy);
		const reason = new Error('cancelled');

		await expect(resolver.resolve('zio.sh', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
		expect(dns.run).not.toHaveBeenCalled();
		expect(http.run).not.toHaveBeenCalled();
	});

	it.each(STRATEGIES)('forwards the abort reason to both methods (%s)', async (strategy) => {
		const { resolver, dns, http } = createResolver(strategy);
		const controller = new AbortController();
		const reason = new Error('cancelled');

		const promise = resolver.resolve('zio.sh', { signal: controller.signal });
		for (const { run, fail } of [dns, http]) {
			const signal = run.mock.calls[0]![1]!.signal!;
			signal.addEventListener('abort', () => fail(signal.reason));
		}

		controller.abort(reason);

		await expect(promise).rejects.toBe(reason);
		expect(dns.run.mock.calls[0]![1]!.signal!.reason).toBe(reason);
		expect(http.run.mock.calls[0]![1]!.signal!.reason).toBe(reason);
	});
});
