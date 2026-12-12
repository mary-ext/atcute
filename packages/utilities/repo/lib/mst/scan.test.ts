import { describe, expect, it } from 'vitest';

import { matchesLower, matchesUpper, normalizeRange } from './scan.ts';

describe('normalizeRange', () => {
	it('computes prefix bounds and intersects them with gt/gte/lt/lte', () => {
		const range = normalizeRange({ prefix: 'app.bsky.feed.post/' });
		expect(range).not.toBeNull();
		expect(matchesLower('app.bsky.feed.post/a', range!.lower)).toBe(true);
		expect(matchesUpper('app.bsky.feed.post/zzzz', range!.upper)).toBe(true);
		expect(matchesUpper('app.bsky.feed.post0', range!.upper)).toBe(false);
		expect(matchesLower('app.bsky.feed.post.', range!.lower)).toBe(false);

		const tightened = normalizeRange({
			prefix: 'app.bsky.feed.post/',
			gt: 'app.bsky.feed.post/100',
			lte: 'app.bsky.feed.post/200',
			reverse: true,
			limit: 10,
		});
		expect(tightened).toEqual({
			lower: { value: 'app.bsky.feed.post/100', inclusive: false },
			upper: { value: 'app.bsky.feed.post/200', inclusive: true },
			reverse: true,
			limit: 10,
		});
	});

	it('returns null for empty ranges and non-positive limits', () => {
		expect(normalizeRange({ limit: 0 })).toBeNull();
		expect(normalizeRange({ limit: -1 })).toBeNull();
		expect(normalizeRange({ gt: 'b', lt: 'a' })).toBeNull();
		expect(normalizeRange({ gt: 'a', lte: 'a' })).toBeNull();
		expect(normalizeRange({ gte: 'a', lt: 'a' })).toBeNull();
		expect(normalizeRange({ gte: 'a', lte: 'a' })).not.toBeNull();
	});
});
