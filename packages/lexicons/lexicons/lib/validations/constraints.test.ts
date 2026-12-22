import { toBytes } from '@atcute/cbor';

import { describe, expect, it } from 'vitest';

import { expectIssues, expectValid, getErrorMessage } from '../_test-util/validation.ts';

import * as v from './index.ts';

const FAMILY = '👨‍👩‍👧‍👦';

describe('constrain()', () => {
	it('limits the range of integers', () => {
		const schema = v.constrain(v.integer(), [v.integerRange(6, 12)]);

		for (const input of [6, 9, 12]) {
			expectValid(schema, input);
		}
		for (const input of [5, 13, -6]) {
			expectIssues(schema, input, [{ code: 'invalid_integer_range', min: 6, max: 12, path: [] }]);
		}
	});

	it.each<[text: string, bytes: number, accepted: boolean]>([
		['aaaaa', 5, false],
		['aaaaaa', 6, true],
		['aaaaaaaaaaaa', 12, true],
		['aaaaaaaaaaaaa', 13, false],
		// counted in UTF-8, where these are longer than their `length`
		['café', 5, false],
		['ééé', 6, true],
		['नमस्ते', 18, false],
		['𝕳𝖊𝖑𝖑𝖔', 20, false],
	])('limits the length of strings to 6-12 bytes: %s (%i bytes)', (input, _bytes, accepted) => {
		const schema = v.constrain(v.string(), [v.stringLength(6, 12)]);

		if (accepted) {
			expectValid(schema, input);
		} else {
			expectIssues(schema, input, [{ code: 'invalid_string_length', minLength: 6, maxLength: 12, path: [] }]);
		}
	});

	it.each<[text: string, graphemes: number, accepted: boolean]>([
		['aaaaa', 5, false],
		['aaaaaa', 6, true],
		['aaaaaaaaaaaa', 12, true],
		['aaaaaaaaaaaaa', 13, false],
		// a single grapheme, but its `length` is within the range
		[FAMILY, 1, false],
		[FAMILY.repeat(6), 6, true],
		[FAMILY.repeat(13), 13, false],
		['🏳️‍🌈', 1, false],
		['🇺🇸'.repeat(7), 7, true],
		['नमस्ते नमस्ते नमस्ते', 11, true],
		['e\u0301'.repeat(7), 7, true],
	])('limits the length of strings to 6-12 graphemes: %s (%i graphemes)', (input, _graphemes, accepted) => {
		const schema = v.constrain(v.string(), [v.stringGraphemes(6, 12)]);

		if (accepted) {
			expectValid(schema, input);
		} else {
			expectIssues(schema, input, [
				{ code: 'invalid_string_graphemes', minGraphemes: 6, maxGraphemes: 12, path: [] },
			]);
		}
	});

	it('takes strings short enough in any unit without a minimum', () => {
		const schema = v.constrain(v.string(), [v.stringGraphemes(0, 15)]);

		for (const input of ['', FAMILY, 'a'.repeat(15)]) {
			expectValid(schema, input);
		}
		expect(v.is(schema, 'a'.repeat(16))).toBe(false);
	});

	it.each([0, 1, 2, 3, 4, 5, 6, 7])('measures %i bytes in either representation', (size) => {
		const bytes = new Uint8Array(size).fill(0x61);
		const encoded = btoa(String.fromCharCode(...bytes));

		for (const input of [toBytes(bytes), { $bytes: encoded }, { $bytes: encoded.replaceAll('=', '') }]) {
			expect(v.is(v.constrain(v.bytes(), [v.bytesSize(size, size)]), input)).toBe(true);
			expect(v.is(v.constrain(v.bytes(), [v.bytesSize(size + 1)]), input)).toBe(false);
			if (size > 0) {
				expect(v.is(v.constrain(v.bytes(), [v.bytesSize(0, size - 1)]), input)).toBe(false);
			}
		}
	});

	it('reports the size of bytes', () => {
		const schema = v.constrain(v.bytes(), [v.bytesSize(6, 12)]);

		expectIssues(schema, { $bytes: 'YQ==' }, [
			{ code: 'invalid_bytes_size', minSize: 6, maxSize: 12, path: [] },
		]);
	});

	it('limits the length of arrays', () => {
		const schema = v.constrain(v.array(v.string()), [v.arrayLength(2, 3)]);

		expectValid(schema, ['a', 'b']);
		expectValid(schema, ['a', 'b', 'c']);
		for (const input of [['a'], ['a', 'b', 'c', 'd']]) {
			expectIssues(schema, input, [{ code: 'invalid_array_length', minLength: 2, maxLength: 3, path: [] }]);
		}
	});

	it('does not resolve a lazy array item before it is used', () => {
		// generated schemas refer to ones that are yet to be defined
		let resolved = false;

		const schema = v.constrain(
			v.array(() => {
				resolved = true;
				return v.string();
			}),
			[v.arrayLength(0, 2)],
		);

		expect(resolved).toBe(false);

		expectValid(schema, ['a']);
		expect(v.is(schema, ['a', 'b', 'c'])).toBe(false);
	});

	it('applies to the standard schema interface', () => {
		const schema = v.constrain(v.array(v.string()), [v.arrayLength(0, 2)]);

		expect(schema['~standard'].validate(['a'])).toEqual({ value: ['a'] });
		expect(schema['~standard'].validate(['a', 'b', 'c'])).toHaveProperty('issues');
	});
});

describe('constraint messages', () => {
	it.each<[schema: v.BaseSchema, input: unknown, message: string]>([
		[v.constrain(v.string(), [v.stringLength(6, 12)]), '', 'a string between 6 and 12 character(s)'],
		[v.constrain(v.string(), [v.stringLength(6)]), '', 'a string at least 6 character(s)'],
		[v.constrain(v.string(), [v.stringLength(0, 1)]), 'ab', 'a string at most 1 character(s)'],
		[v.constrain(v.string(), [v.stringLength(6, 6)]), '', 'a string 6 character(s)'],
		[v.constrain(v.string(), [v.stringGraphemes(6, 12)]), '', 'a string between 6 and 12 grapheme(s)'],
		[v.constrain(v.bytes(), [v.bytesSize(6, 12)]), { $bytes: '' }, 'a byte array between 6 and 12 byte(s)'],
		[v.constrain(v.array(v.string()), [v.arrayLength(2, 3)]), [], 'an array between 2 and 3 item(s)'],
		[v.constrain(v.integer(), [v.integerRange(6, 12)]), 0, 'an integer between 6 and 12'],
		[v.constrain(v.integer(), [v.integerRange(6)]), 0, 'an integer of at least 6'],
		[v.constrain(v.integer(), [v.integerRange(0)]), -1, 'an integer of at least 0'],
		[v.constrain(v.integer(), [v.integerRange(0, 5)]), 6, 'an integer between 0 and 5'],
		[v.constrain(v.integer(), [v.integerRange(-Infinity, 5)]), 6, 'an integer of at most 5'],
		[v.constrain(v.integer(), [v.integerRange(6, 6)]), 0, 'an integer of exactly 6'],
	])('%#: $2', (schema, input, message) => {
		expect(getErrorMessage(schema, input)).toContain(`(expected ${message})`);
	});
});
