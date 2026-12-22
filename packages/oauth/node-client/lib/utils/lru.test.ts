import { describe, expect, it } from 'vitest';

import { LRUCache } from './lru.ts';

/** creates a cache with `a`, `b` and `c` set in that order */
const createCache = (size = 3): LRUCache<string, number> => {
	const cache = new LRUCache<string, number>(size);
	cache.set('a', 1);
	cache.set('b', 2);
	cache.set('c', 3);
	return cache;
};

describe('eviction', () => {
	it.each<[name: string, touch: (cache: LRUCache<string, number>) => void, remaining: string[]]>([
		['the oldest entry', () => {}, ['d', 'c', 'b']],
		['the least recently read entry', (cache) => cache.get('a'), ['d', 'a', 'c']],
		['the least recently written entry', (cache) => cache.set('a', 10), ['d', 'a', 'c']],
		['regardless of peeking', (cache) => cache.peek('a'), ['d', 'c', 'b']],
	])('drops %s', (_name, touch, remaining) => {
		const cache = createCache();
		touch(cache);
		cache.set('d', 4);

		expect([...cache.keys()]).toEqual(remaining);
	});

	it('works with a single slot', () => {
		expect([...createCache(1)]).toEqual([['c', 3]]);
	});
});

// each position takes a different path through the linked list
it.each([
	['newest', 'c', ['b', 'a']],
	['middle', 'b', ['c', 'a']],
	['oldest', 'a', ['c', 'b']],
])('deletes the %s entry, keeping the rest in order', (_name, key, remaining) => {
	const cache = createCache();

	expect(cache.delete(key)).toBe(true);
	expect(cache.delete(key)).toBe(false);
	expect(cache.has(key)).toBe(false);
	expect([...cache.keys()]).toEqual(remaining);

	// the freed slot is usable again
	cache.set('d', 4);
	expect([...cache.keys()]).toEqual(['d', ...remaining]);
});

it('iterates from most to least recently used', () => {
	const cache = createCache(5);
	cache.get('b');

	expect([...cache]).toEqual([
		['b', 2],
		['c', 3],
		['a', 1],
	]);
	expect([...cache.values()]).toEqual([2, 3, 1]);
});

it('updates and clears values', () => {
	const cache = createCache();
	cache.set('a', 10);
	expect(cache.get('a')).toBe(10);
	expect(cache.size).toBe(3);

	cache.clear();
	expect(cache.get('a')).toBeUndefined();
	expect(cache.peek('a')).toBeUndefined();
	expect([...cache]).toEqual([]);
});
