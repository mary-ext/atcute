import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { CidLruCache } from './lru.ts';

const cidOf = (n: number): Uint8Array => {
	const digest = new Uint8Array(32);
	digest[0] = n;
	return CID.fromDigest(CID.CODEC_DCBOR, digest).bytes;
};

describe('CidLruCache', () => {
	it('evicts the least recently used entry when capacity is exceeded', () => {
		const cache = new CidLruCache<string>(2);
		const a = cidOf(1);
		const b = cidOf(2);
		const c = cidOf(3);

		cache.put(a, 'a');
		cache.put(b, 'b');
		// touch `a` so `b` becomes LRU
		expect(cache.get(a)).toBe('a');

		cache.put(c, 'c');

		expect(cache.size).toBe(2);
		expect(cache.has(a)).toBe(true);
		expect(cache.has(b)).toBe(false);
		expect(cache.has(c)).toBe(true);
	});

	it('handles capacity 0, capacity 1, updates, deletes, and clear', () => {
		const zero = new CidLruCache<string>(0);
		zero.put(cidOf(1), 'a');
		expect(zero.size).toBe(0);
		expect(zero.get(cidOf(1))).toBeUndefined();

		const one = new CidLruCache<string>(1);
		const a = cidOf(1);
		const b = cidOf(2);
		one.put(a, 'a1');
		one.put(a, 'a2');
		expect(one.peek(a)).toBe('a2');
		expect(one.size).toBe(1);

		one.put(b, 'b');
		expect(one.has(a)).toBe(false);
		expect(one.get(b)).toBe('b');

		expect(one.delete(b)).toBe(true);
		expect(one.delete(b)).toBe(false);
		expect(one.size).toBe(0);

		one.put(a, 'a');
		one.clear();
		expect(one.size).toBe(0);
	});
});
