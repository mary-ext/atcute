import { create } from '@oomfware/eval';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { expectIssues, expectValid, getErrorMessage } from '../_test-util/validation.ts';

import * as v from './index.ts';
import { codegen } from './utils.ts';

// objects are validated by generated code where eval is available, which has to agree with the interpreter
describe.each([
	['with eval', create()],
	['without eval', undefined],
])('%s', (_name, tag) => {
	beforeEach(() => {
		vi.spyOn(codegen, 'value', 'get').mockReturnValue(tag);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('object()', () => {
		it('fills in defaults, and keeps unknown fields', () => {
			const schema = v.object({
				required: v.literal('alice'),

				unfilled: v.optional(v.string()),
				filled: v.optional(v.string()),

				defaulted: v.optional(v.string(), 'defaulted'),
				defaultedFn: v.optional(v.string(), () => 'defaulted-fn'),
			});

			const input = { required: 'alice', filled: 'filled', unspecified: 'unspecified' };

			expect(v.parse(schema, input)).toEqual({
				...input,
				defaulted: 'defaulted',
				defaultedFn: 'defaulted-fn',
			});
			// must not have been filled in place
			expect(input).not.toHaveProperty('defaulted');

			expectValid(schema, { required: 'alice', defaulted: 'a', defaultedFn: 'b' });
		});

		it('returns the input itself if nothing changed', () => {
			const schema = v.object({ a: v.string(), b: v.optional(v.string()) });
			const input = { a: 'a' };

			expect(v.parse(schema, input)).toBe(input);
		});

		it('reports every issue', () => {
			const schema = v.object({
				name: v.string(),
				missing: v.integer(),
				optional: v.optional(v.integer()),
				nested: v.object({ value: v.boolean() }),
			});

			expectIssues(schema, { name: 1, optional: 'a', nested: { value: 'b' } }, [
				{ code: 'invalid_type', expected: 'string', path: ['name'] },
				{ code: 'missing_value', path: ['missing'] },
				{ code: 'invalid_type', expected: 'integer', path: ['optional'] },
				{ code: 'invalid_type', expected: 'boolean', path: ['nested', 'value'] },
			]);
			expect(getErrorMessage(schema, { name: 1 })).toBe(
				'invalid_type at .name (expected string) (+2 other issue(s))',
			);
		});

		it('tells missing values apart from undefined ones', () => {
			const schema = v.object({ a: v.string() });

			expectIssues(schema, {}, [{ code: 'missing_value', path: ['a'] }]);
			expectIssues(schema, { a: undefined }, [{ code: 'invalid_type', expected: 'string', path: ['a'] }]);
		});

		it.each([123, 'hello', null, undefined, []])('rejects %j', (input) => {
			const schema = v.object({});

			expectIssues(schema, input, [{ code: 'invalid_type', expected: 'object', path: [] }]);
		});

		it('handles a __proto__ field', () => {
			const schema = v.object({ ['__proto__']: v.literal('bob') });

			expect(v.parse(schema, { ['__proto__']: 'bob' })).toEqual({ ['__proto__']: 'bob' });
			expect(v.is(schema, { ['__proto__']: 'alice' })).toBe(false);
		});

		it('handles recursive schemas', () => {
			const schema = v.object({
				value: v.integer(),
				get next() {
					return v.optional(schema);
				},
			});

			expectValid(schema, { value: 1, next: { value: 2, next: { value: 3 } } });
			expectIssues(schema, { value: 1, next: { value: 2, next: { value: 'a' } } }, [
				{ code: 'invalid_type', expected: 'integer', path: ['next', 'next', 'value'] },
			]);
		});

		it('passes changes made by nested schemas along', () => {
			const item = v.object({ value: v.optional(v.integer(), 1) });
			const schema = v.object({ item: item, list: v.array(item) });

			expect(v.parse(schema, { item: {}, list: [{ value: 2 }, {}] })).toEqual({
				item: { value: 1 },
				list: [{ value: 2 }, { value: 1 }],
			});
		});
	});

	describe('record()', () => {
		const schema = v.record(
			v.tidString(),
			v.object({ $type: v.literal('com.example.post'), text: v.string() }),
		);

		it('validates the object, requiring $type', () => {
			expectValid(schema, { $type: 'com.example.post', text: 'hello' });
			expectIssues(schema, { text: 'hello' }, [{ code: 'missing_value', path: ['$type'] }]);
			expectIssues(schema, { $type: 'com.example.like', text: 'hello' }, [
				{ code: 'invalid_literal', expected: ['com.example.post'], path: ['$type'] },
			]);
		});

		it('can be used as a field', () => {
			const wrapper = v.object({ $type: v.optional(v.literal('com.example.wrapper')), post: schema });

			expectValid(wrapper, { post: { $type: 'com.example.post', text: 'hello' } });
			for (const input of [
				{},
				{ post: 'hello' },
				{ post: { text: 'hello' } },
				{ post: { $type: 'com.example.post', text: 123 } },
			]) {
				expect(v.is(wrapper, input), JSON.stringify(input)).toBe(false);
			}
		});

		it.each([
			['no $type', {}],
			['a $type that is not a literal', { $type: v.string() }],
		])('throws if the object has %s', (_case, shape) => {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately malformed
			const malformed = v.record(v.tidString(), v.object(shape as v.RecordObjectShape));

			expect(() => v.is(malformed, {})).toThrow('$type');
		});
	});

	describe.each([
		['open', false],
		['closed', true],
	])('variant(), %s', (_case, closed) => {
		const schema = v.variant(
			[
				v.object({
					$type: v.literal('com.example.label'),
					preference: v.literalEnum(['allow', 'hide', 'warn']),
				}),
				v.object({ $type: v.literal('com.example.adult'), enabled: v.optional(v.boolean(), false) }),
				v.record(v.tidString(), v.object({ $type: v.literal('com.example.post'), text: v.string() })),
			],
			closed,
		);

		it('validates the member named by $type', () => {
			expectValid(schema, { $type: 'com.example.label', preference: 'allow' });
			expectValid(schema, { $type: 'com.example.post', text: 'hello' });
			expect(v.parse(schema, { $type: 'com.example.adult' })).toEqual({
				$type: 'com.example.adult',
				enabled: false,
			});

			expectIssues(schema, { $type: 'com.example.adult', enabled: 123 }, [
				{ code: 'invalid_type', expected: 'boolean', path: ['enabled'] },
			]);
			expectIssues(schema, { $type: 'com.example.post', text: 123 }, [
				{ code: 'invalid_type', expected: 'string', path: ['text'] },
			]);
		});

		it(`${closed ? 'rejects' : 'accepts'} unknown members`, () => {
			const input = { $type: 'com.example.unknown', hello: 'world' };

			if (closed) {
				expectIssues(schema, input, [
					{
						code: 'invalid_variant',
						expected: ['com.example.label', 'com.example.adult', 'com.example.post'],
						path: [],
					},
				]);
			} else {
				expectValid(schema, input);
			}
		});

		it('rejects values without a $type', () => {
			expectIssues(schema, 123, [{ code: 'invalid_type', expected: 'object', path: [] }]);
			expectIssues(schema, {}, [{ code: 'missing_value', path: ['$type'] }]);
			expect(v.is(schema, { $type: 123 })).toBe(false);
		});
	});
});

describe('array()', () => {
	it('reports issues by index', () => {
		const schema = v.array(v.literalEnum(['alice', 'bob']));
		const expected = ['alice', 'bob'];

		expectValid(schema, ['alice', 'bob']);
		expectValid(schema, []);
		expectIssues(schema, 123, [{ code: 'invalid_type', expected: 'array', path: [] }]);
		expectIssues(
			schema,
			['alice', 'olivia', 'walter'],
			[
				{ code: 'invalid_literal', expected, path: [1] },
				{ code: 'invalid_literal', expected, path: [2] },
			],
		);
		expect(getErrorMessage(schema, ['alice', 'olivia', 'walter'])).toBe(
			'invalid_literal at .1 (expected "alice" or "bob") (+1 other issue(s))',
		);
	});

	it('fills in defaults in a copy', () => {
		const input = ['alice', undefined];

		expect(v.parse(v.array(v.optional(v.string(), 'erin')), input)).toEqual(['alice', 'erin']);
		expect(input).toEqual(['alice', undefined]);
	});
});

describe('errors', () => {
	const schema = v.object({ name: v.literal('alice') });
	const expected = {
		name: 'ValidationError',
		message: 'invalid_literal at .name (expected "alice")',
		issues: [{ code: 'invalid_literal', expected: ['alice'], path: ['name'] }],
	};

	it('can be thrown', () => {
		const result = v.safeParse(schema, { name: 'bob' });
		assert(!result.ok);

		expect(() => result.throw()).toThrow(v.ValidationError);
		expect(() => result.throw()).toThrow(expect.objectContaining(expected));
		expect(() => v.parse(schema, { name: 'bob' })).toThrow(expect.objectContaining(expected));
	});

	it('are reported through the standard schema interface', () => {
		expect(schema['~standard'].validate({ name: 'alice' })).toEqual({ value: { name: 'alice' } });
		expect(schema['~standard'].validate({ name: 'bob' })).toEqual({
			issues: [{ message: 'expected "alice"', path: ['name'] }],
		});
	});
});

describe('space()', () => {
	it('describes a space', () => {
		const key = v.tidString();
		const collections = ['com.example.post', 'com.example.reply'] as const;

		expect(v.space('com.example.group', { key, collections: [...collections] })).toMatchObject({
			kind: 'metadata',
			type: 'space',
			nsid: 'com.example.group',
			key,
			collections,
		});
	});
});
