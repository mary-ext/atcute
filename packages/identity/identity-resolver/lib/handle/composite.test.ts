import { describe, expect, it, vi } from 'vitest';

import type { HandleResolver } from '../types.ts';

import { CompositeHandleResolver, type CompositeStrategy } from './composite.ts';

describe('CompositeHandleResolver', () => {
	const strategies: CompositeStrategy[] = ['race', 'dns-first', 'http-first', 'both'];

	it.each(strategies)('rejects without resolving if already aborted (%s)', async (strategy) => {
		const resolve = vi.fn<HandleResolver['resolve']>();
		const resolver = new CompositeHandleResolver({
			strategy,
			methods: { dns: { resolve }, http: { resolve } },
		});

		const reason = new Error(`cancelled`);

		await expect(resolver.resolve('zio.sh', { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
		expect(resolve).not.toHaveBeenCalled();
	});

	it.each(strategies)('forwards the abort reason to both methods (%s)', async (strategy) => {
		const resolve = vi.fn<HandleResolver['resolve']>((_handle, options) => {
			const { promise, reject } = Promise.withResolvers<never>();
			const signal = options!.signal!;

			signal.addEventListener('abort', () => reject(signal.reason));
			return promise;
		});
		const resolver = new CompositeHandleResolver({
			strategy,
			methods: { dns: { resolve }, http: { resolve } },
		});

		const controller = new AbortController();
		const reason = new Error(`cancelled`);

		const promise = resolver.resolve('zio.sh', { signal: controller.signal });
		controller.abort(reason);

		await expect(promise).rejects.toBe(reason);
		expect(resolve).toHaveBeenCalledTimes(2);
	});
});
