import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MemoryDpopNonceProvider } from './nonce.ts';

const ALICE = { jkt: 'alice-key' };
const BOB = { jkt: 'bob-key' };

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

it('accepts a nonce once', () => {
	const nonces = new MemoryDpopNonceProvider();
	const nonce = nonces.create(ALICE);

	expect(nonces.consume(nonce, ALICE)).toBe(true);
	expect(nonces.consume(nonce, ALICE)).toBe(false);
	expect(nonces.consume('never-issued', ALICE)).toBe(false);
});

it('spends a nonce presented with another key', () => {
	const nonces = new MemoryDpopNonceProvider();
	const nonce = nonces.create(ALICE);

	expect(nonces.consume(nonce, BOB)).toBe(false);
	expect(nonces.consume(nonce, ALICE)).toBe(false);
});

it('expires nonces after the ttl', () => {
	const nonces = new MemoryDpopNonceProvider({ ttl: 10 });
	const first = nonces.create(ALICE);
	const second = nonces.create(ALICE);

	vi.advanceTimersByTime(10_000);
	expect(nonces.consume(first, ALICE)).toBe(true);

	vi.advanceTimersByTime(1);
	expect(nonces.consume(second, ALICE)).toBe(false);
});

it('keeps live nonces while pruning expired ones', () => {
	const nonces = new MemoryDpopNonceProvider({ ttl: 10 });
	// enough to go past the pruning threshold twice
	for (let i = 0; i < 600; i++) {
		nonces.create(BOB);
	}

	vi.advanceTimersByTime(6_000);
	const live = nonces.create(ALICE);

	// far enough for the first batch to expire, and for pruning to be due again
	vi.advanceTimersByTime(4_001);
	nonces.create(BOB);

	expect(nonces.consume(live, ALICE)).toBe(true);
});
