import * as v from '@atcute/lexicons/validations';

import { describe, expect, it } from 'vitest';

import { constructParamsHandler } from './request-params.ts';

const schema = v.object({
	repo: v.string(),
	limit: v.optional(v.integer(), 50),
	reverse: v.optional(v.boolean()),
	tags: v.optional(v.array(v.string())),
});

const parse = (query: string) => {
	const handle = constructParamsHandler(schema);
	return handle(new URLSearchParams(query));
};

const parseOk = (query: string) => {
	const result = parse(query);
	if (!result.ok) {
		throw new Error(`expected ${query} to parse, got ${result.message}`);
	}

	return result.value;
};

const parseErr = (query: string) => {
	const result = parse(query);
	if (result.ok) {
		throw new Error(`expected ${query} to fail, got ${JSON.stringify(result.value)}`);
	}

	return result.issues.map((issue) => issue.code);
};

describe('constructParamsHandler', () => {
	it('coerces decimal integers', () => {
		expect(parseOk('repo=a&limit=100')).toMatchObject({ limit: 100 });
		expect(parseOk('repo=a&limit=-5')).toMatchObject({ limit: -5 });
		expect(parseOk('repo=a&limit=007')).toMatchObject({ limit: 7 });
		expect(Object.is(parseOk('repo=a&limit=-0').limit, 0)).toBe(true);
	});

	it('rejects integers that are not decimal notation', () => {
		expect(parseErr('repo=a&limit=0x10')).toEqual(['invalid_type']);
		expect(parseErr('repo=a&limit=1e2')).toEqual(['invalid_type']);
		expect(parseErr('repo=a&limit=0b101')).toEqual(['invalid_type']);
		expect(parseErr('repo=a&limit= 10 ')).toEqual(['invalid_type']);
		expect(parseErr('repo=a&limit=1.5')).toEqual(['invalid_type']);
		expect(parseErr('repo=a&limit=Infinity')).toEqual(['invalid_type']);
		expect(parseErr('repo=a&limit=invalid')).toEqual(['invalid_type']);
	});

	it('rejects integers beyond the safe range', () => {
		expect(parseErr('repo=a&limit=99999999999999999999')).toEqual(['invalid_type']);
	});

	it('treats an empty value as an absent parameter', () => {
		expect(parseOk('repo=a&limit=')).toEqual({ repo: 'a', limit: 50 });
		expect(parseOk('repo=a&reverse=')).toEqual({ repo: 'a', limit: 50 });
		expect(parseErr('repo=')).toEqual(['missing_value']);
	});

	it('drops empty values out of repeated parameters', () => {
		expect(parseOk('repo=a&tags=&tags=x')).toMatchObject({ tags: ['x'] });
	});

	it('leaves an absent array parameter unset', () => {
		expect(parseOk('repo=a')).toEqual({ repo: 'a', limit: 50 });
		expect(parseOk('repo=a&tags=')).toEqual({ repo: 'a', limit: 50 });

		const required = constructParamsHandler(v.object({ tags: v.array(v.string()) }));
		expect(required(new URLSearchParams('')).ok).toBe(false);
	});

	it('still rejects malformed booleans', () => {
		expect(parseErr('repo=a&reverse=1')).toEqual(['invalid_type']);
	});

	it('rejects a repeated value for a scalar parameter', () => {
		expect(parseErr('repo=a&limit=1&limit=2')).toEqual(['invalid_type']);
	});

	it('coerces constrained integer and array parameters', () => {
		const constrained = constructParamsHandler(
			v.object({
				limit: v.optional(v.constrain(v.integer(), [v.integerRange(1, 100)]), 50),
				ids: v.optional(v.constrain(v.array(v.integer()), [v.arrayLength(1, 5)])),
			}),
		);

		expect(constrained(new URLSearchParams('limit=25&ids=1&ids=2'))).toEqual({
			ok: true,
			value: { limit: 25, ids: [1, 2] },
		});
		expect(constrained(new URLSearchParams('limit=200')).ok).toBe(false);
	});

	it('coerces literal and literalEnum parameters', () => {
		const literals = constructParamsHandler(
			v.object({
				flag: v.optional(v.literal(true)),
				version: v.optional(v.literal(2)),
				mode: v.optional(v.literal('fast')),
				tier: v.optional(v.literalEnum([1, 2, 3])),
				tiers: v.optional(v.array(v.literalEnum([1, 2, 3]))),
				kind: v.optional(v.literalEnum(['a', 'b'])),
				bools: v.optional(v.literalEnum([true, false])),
				mixed: v.optional(v.literalEnum([1, 'auto', true])),
			}),
		);

		expect(
			literals(
				new URLSearchParams(
					'flag=true&version=2&mode=fast&tier=3&tiers=1&tiers=2&kind=a&bools=false&mixed=1',
				),
			),
		).toEqual({
			ok: true,
			value: {
				flag: true,
				version: 2,
				mode: 'fast',
				tier: 3,
				tiers: [1, 2],
				kind: 'a',
				bools: false,
				mixed: 1,
			},
		});

		expect(literals(new URLSearchParams('mixed=auto'))).toEqual({ ok: true, value: { mixed: 'auto' } });
		expect(literals(new URLSearchParams('mixed=true'))).toEqual({ ok: true, value: { mixed: true } });

		expect(literals(new URLSearchParams('flag=false')).ok).toBe(false);
		expect(literals(new URLSearchParams('version=3')).ok).toBe(false);
		expect(literals(new URLSearchParams('tier=99')).ok).toBe(false);
		expect(literals(new URLSearchParams('tier=abc')).ok).toBe(false);
		expect(literals(new URLSearchParams('mixed=other')).ok).toBe(false);
	});
});
