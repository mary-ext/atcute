import { literal, object, record, string, tidString } from '@atcute/lexicons/validations';

import { describe, expect, it } from 'vitest';

import { parseCollections, parseDids } from './filters.ts';

const post = record(tidString(), object({ $type: literal('com.example.post'), text: string() }));

describe('parseCollections()', () => {
	it('matches everything if omitted', () => {
		const collections = parseCollections(undefined);

		expect(collections.wire).toBeUndefined();
		expect(collections.has('com.example.post')).toBe(true);
	});

	it('normalizes schemas, modules, NSIDs and patterns', () => {
		const { wire, schemas } = parseCollections([
			post,
			{ mainSchema: post },
			'com.example.post',
			'com.example.like',
			'com.example.feed.*',
			'com.example.feed.*',
		]);

		expect(wire).toEqual(['com.example.post', 'com.example.like', 'com.example.feed.*']);
		expect([...schemas]).toEqual([['com.example.post', post]]);
	});

	it.each([
		['com.example.post', true],
		['com.example.posts', false],
		['com.example.feed.like', true],
		['com.example.feed.deeply.nested', true],
		['com.example.feed', false],
		['com.example.feedback.like', false],
	])('matches %s: %s', (collection, expected) => {
		expect(parseCollections(['com.example.post', 'com.example.feed.*']).has(collection)).toBe(expected);
	});

	it.each(['', '*', '.*', 'com.example.*.post', 'com.example.feed*', 'not a collection'])(
		'throws on %j',
		(filter) => {
			expect(() => parseCollections([filter])).toThrow(TypeError);
		},
	);

	it('throws if empty, which servers take for everything', () => {
		expect(() => parseCollections([])).toThrow(RangeError);
	});

	it('throws if there are too many, not counting duplicates', () => {
		const filters = Array.from({ length: 100 }, (_, i) => `com.example.c${i}`);

		expect(parseCollections([...filters, ...filters]).wire).toHaveLength(100);
		expect(() => parseCollections([...filters, 'com.example.last'])).toThrow(RangeError);
	});
});

describe('parseDids()', () => {
	it('deduplicates', () => {
		expect(parseDids(['did:web:a.test', 'did:web:a.test'])).toEqual(new Set(['did:web:a.test']));
		expect(parseDids(undefined)).toBeUndefined();
	});

	it('throws on invalid or too many DIDs', () => {
		// @ts-expect-error
		expect(() => parseDids(['alice.test'])).toThrow(TypeError);
		expect(() => parseDids(Array.from({ length: 10_001 }, (_, i) => `did:web:${i}.test` as const))).toThrow(
			RangeError,
		);
	});
});
