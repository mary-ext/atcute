import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MemoryStore } from './memory-store.ts';

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

it.each([
	['unbounded', {}],
	['bounded', { maxSize: 3 }],
])('stores, overwrites, deletes and clears values when %s', (_name, options) => {
	const store = new MemoryStore<string, number>(options);
	store.set('a', 1);
	store.set('a', 2);
	store.set('b', 3);
	store.set('c', 4);
	expect(store.get('a')).toBe(2);
	expect(store.get('missing')).toBeUndefined();

	store.delete('a');
	expect(store.get('a')).toBeUndefined();
	expect(store.get('b')).toBe(3);

	store.clear();
	expect(store.get('b')).toBeUndefined();
});

it('evicts the least recently used value past maxSize', () => {
	const store = new MemoryStore<string, number>({ maxSize: 2 });
	store.set('a', 1);
	store.set('b', 2);
	store.get('a');
	store.set('c', 3);

	expect(store.get('a')).toBe(1);
	expect(store.get('b')).toBeUndefined();
	expect(store.get('c')).toBe(3);
});

describe('ttl', () => {
	it('expires values, counting from the last write', () => {
		const store = new MemoryStore<string, number>({ ttl: 1000 });
		store.set('a', 1);

		vi.advanceTimersByTime(600);
		store.set('a', 2);

		vi.advanceTimersByTime(1000);
		expect(store.get('a')).toBe(2);

		vi.advanceTimersByTime(1);
		expect(store.get('a')).toBeUndefined();
	});

	it('leaves no timer behind unless purging', () => {
		const store = new MemoryStore<string, number>({ ttl: 1000 });
		store.set('a', 1);

		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('ttlAutopurge', () => {
	it('drops expired values by itself, and stops once empty', () => {
		const store = new MemoryStore<string, WeakKey>({ ttl: 1000, ttlAutopurge: true });
		store.set('a', {});
		vi.advanceTimersByTime(600);
		store.set('b', {});
		expect(vi.getTimerCount()).toBe(1);

		// the timer keeps going for as long as there's something left to expire
		vi.advanceTimersByTime(500);
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(1000);
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		['dispose()', (store: MemoryStore<string, number>) => store.dispose()],
		['Symbol.dispose', (store: MemoryStore<string, number>) => store[Symbol.dispose]()],
		['clear()', (store: MemoryStore<string, number>) => store.clear()],
	])('stops on %s', (_name, stop) => {
		const store = new MemoryStore<string, number>({ ttl: 1000, ttlAutopurge: true });
		store.set('a', 1);
		expect(vi.getTimerCount()).toBe(1);

		stop(store);
		expect(vi.getTimerCount()).toBe(0);
	});
});
