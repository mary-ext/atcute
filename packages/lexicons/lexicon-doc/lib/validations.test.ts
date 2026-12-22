import type * as v from '@atcute/lexicons/validations';

import { assert, describe, expect, it } from 'vitest';

import type * as t from './types.ts';
import { RecordValidator } from './validations.ts';

const NSID = 'com.example.record';
const CID = 'bafyreihvzsz6wxhv5idsmsjfbx5jdmfrqx3h4oqw2vvxpwzcdpavqzkp4m';

/** creates a validator for a record with the given fields */
const createValidator = (
	record: Omit<t.LexObject, 'type'>,
	{ key, defs = {} }: { key?: t.LexRecord['key']; defs?: Record<string, t.LexUserType> } = {},
): RecordValidator => {
	const document: t.LexiconDoc = {
		lexicon: 1,
		id: NSID,
		defs: { main: { type: 'record', key, record: { type: 'object', ...record } }, ...defs },
	};

	return new RecordValidator({ [NSID]: document }, NSID);
};

const run = (validator: RecordValidator, fields: object, options?: v.ValidationOptions) => {
	return validator.try({ key: null, object: { $type: NSID, ...fields } }, options);
};

/** returns the fields after validation */
const accept = (validator: RecordValidator, fields: object, options?: v.ValidationOptions): object => {
	const result = run(validator, fields, options);
	assert(result.ok, `expected ${JSON.stringify(fields)} to be accepted`);

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- just validated
	const { $type: _type, ...rest } = result.value.object as { $type: string };
	return rest;
};

/** returns the code and path of each issue, relative to the record */
const reject = (validator: RecordValidator, fields: object, options?: v.ValidationOptions): string[] => {
	const result = run(validator, fields, options);
	assert(!result.ok, `expected ${JSON.stringify(fields)} to be rejected`);

	return result.issues.map((issue) => {
		expect(issue.path[0]).toBe('object');
		return `${issue.code} at ${issue.path.slice(1).join('.')}`;
	});
};

describe('RecordValidator', () => {
	it('throws if the document does not define a record', () => {
		const docs: Record<string, t.LexiconDoc> = {
			'com.example.query': { lexicon: 1, id: 'com.example.query', defs: { main: { type: 'query' } } },
		};

		expect(() => new RecordValidator(docs, 'com.example.nonexistent')).toThrow(
			`can't find document: com.example.nonexistent`,
		);
		expect(() => new RecordValidator(docs, 'com.example.query')).toThrow(
			'com.example.query is not a record definition (got query)',
		);
	});

	it('gives the same verdict from every method', () => {
		const validator = createValidator({ required: ['text'], properties: { text: { type: 'string' } } });
		const valid = { key: 'self', object: { $type: NSID, text: 'hello' } };
		const invalid = { key: 'self', object: { $type: NSID } };

		expect(validator.parse(valid)).toEqual(valid);
		expect(validator.try(valid)).toEqual({ ok: true, value: valid });
		expect(validator.is(valid)).toBe(true);

		expect(() => validator.parse(invalid)).toThrow('missing_value at .object.text');
		expect(validator.try(invalid)).toMatchObject({
			ok: false,
			issues: [{ code: 'missing_value', path: ['object', 'text'] }],
		});
		expect(validator.is(invalid)).toBe(false);
	});

	it('requires the $type of the record', () => {
		const validator = createValidator({});

		expect(validator.is({ key: null, object: { $type: NSID } })).toBe(true);
		expect(validator.is({ key: null, object: { $type: 'com.example.other' } })).toBe(false);
		expect(validator.is({ key: null, object: {} })).toBe(false);
	});

	it.each<[key: t.LexRecord['key'], valid: string, invalid: string]>([
		['tid', '3m6bkzurm4c7w', 'not-a-tid'],
		['nsid', 'com.example.foo', 'self'],
		['literal:self', 'self', 'other'],
	])('validates keys of type %s', (key, valid, invalid) => {
		const validator = createValidator({}, { key });
		const object = { $type: NSID };

		expect(validator.is({ key: valid, object })).toBe(true);
		expect(validator.is({ key: invalid, object })).toBe(false);
		// the key isn't always known
		expect(validator.is({ key: null, object })).toBe(true);
	});

	describe('fields', () => {
		it.each<
			[name: string, spec: t.LexDefinableField, valid: unknown[], invalid: [value: unknown, code: string][]]
		>([
			['a boolean', { type: 'boolean' }, [true, false], [[1, 'invalid_type']]],
			['a constant boolean', { type: 'boolean', const: true }, [true], [[false, 'invalid_literal']]],
			['an integer', { type: 'integer' }, [-1, 0, 1], [[1.5, 'invalid_type']]],
			['a constant integer', { type: 'integer', const: 5 }, [5], [[6, 'invalid_literal']]],
			['an integer enum', { type: 'integer', enum: [3, 1] }, [1, 3], [[2, 'invalid_literal']]],
			['a string', { type: 'string' }, ['', 'hello'], [[1, 'invalid_type']]],
			['a constant string', { type: 'string', const: 'a' }, ['a'], [['b', 'invalid_literal']]],
			['a string enum', { type: 'string', enum: ['a', 'b'] }, ['a', 'b'], [['c', 'invalid_literal']]],
			['a string with known values', { type: 'string', knownValues: ['a'] }, ['a', 'b'], []],
			[
				'a string with limited length',
				{ type: 'string', minLength: 1, maxLength: 3 },
				['a', 'aaa'],
				[
					['', 'invalid_string_length'],
					['aaaa', 'invalid_string_length'],
				],
			],
			[
				'a string with limited graphemes',
				{ type: 'string', minGraphemes: 1, maxGraphemes: 2 },
				['a', '👨‍👩‍👧‍👦👨‍👩‍👧‍👦'],
				[
					['', 'invalid_string_graphemes'],
					['aaa', 'invalid_string_graphemes'],
				],
			],
			[
				'bytes with limited size',
				{ type: 'bytes', minLength: 1, maxLength: 3 },
				[{ $bytes: 'YQ' }, { $bytes: 'YWFh' }],
				[
					[{ $bytes: '' }, 'invalid_bytes_size'],
					[{ $bytes: 'YWFhYQ' }, 'invalid_bytes_size'],
					['YQ', 'invalid_type'],
				],
			],
			['a cid-link', { type: 'cid-link' }, [{ $link: CID }], [[{ $link: 'a' }, 'invalid_type']]],
			['an unknown', { type: 'unknown' }, [{ a: 1 }], [['a', 'invalid_type']]],
			[
				'an array with limited length',
				{ type: 'array', items: { type: 'string' }, minLength: 1, maxLength: 2 },
				[['a'], ['a', 'b']],
				[
					[[], 'invalid_array_length'],
					[['a', 'b', 'c'], 'invalid_array_length'],
					['a', 'invalid_type'],
				],
			],
		])('validates %s', (_name, spec, valid, invalid) => {
			const validator = createValidator({ properties: { field: spec } });

			for (const value of valid) {
				expect(accept(validator, { field: value })).toEqual({ field: value });
			}
			for (const [value, code] of invalid) {
				expect(reject(validator, { field: value })).toEqual([`${code} at field`]);
			}
		});

		it.each<[format: t.LexStringFormat, valid: string]>([
			['at-identifier', 'alice.test'],
			['at-uri', 'at://alice.test'],
			['cid', CID],
			['datetime', '2024-01-01T00:00:00.000Z'],
			['did', 'did:web:alice.test'],
			['handle', 'alice.test'],
			['language', 'en'],
			['nsid', 'com.example.foo'],
			['record-key', 'self'],
			['space-ref', 'at:space/did:web:alice.test/com.example.group/self'],
			['tid', '3m6bkzurm4c7w'],
			['uri', 'https://example.com'],
		])('validates strings in the %s format', (format, valid) => {
			const validator = createValidator({ properties: { field: { type: 'string', format } } });

			expect(accept(validator, { field: valid })).toEqual({ field: valid });
			expect(reject(validator, { field: 'not valid' })).toEqual(['invalid_string_format at field']);
		});

		it.each<[bounds: Partial<t.LexInteger>, valid: number[], invalid: number[]]>([
			[{ minimum: 10, maximum: 100 }, [10, 100], [9, 101]],
			[{ minimum: 0, maximum: 5 }, [0, 5], [-1, 6]],
			[{ minimum: 5 }, [5, 1000], [4]],
			[{ minimum: 0 }, [0, 1000], [-1]],
			[{ minimum: -5 }, [-5, 0], [-6]],
			[{ maximum: 5 }, [-10, 0, 5], [6]],
		])('limits integers to %j', (bounds, valid, invalid) => {
			const validator = createValidator({ properties: { field: { type: 'integer', ...bounds } } });

			for (const value of valid) {
				expect(accept(validator, { field: value })).toEqual({ field: value });
			}
			for (const value of invalid) {
				expect(reject(validator, { field: value })).toEqual(['invalid_integer_range at field']);
			}
		});
	});

	describe('optional, nullable and default values', () => {
		it('fills in defaults', () => {
			const validator = createValidator({
				properties: {
					theme: { type: 'string', enum: ['light', 'dark', 'auto'], default: 'auto' },
					notifications: { type: 'boolean', default: true },
					maxItems: { type: 'integer', default: 50 },
					other: { type: 'string' },
				},
			});

			expect(accept(validator, {})).toEqual({ theme: 'auto', notifications: true, maxItems: 50 });
			expect(accept(validator, { theme: 'dark', notifications: false, maxItems: 1 })).toEqual({
				theme: 'dark',
				notifications: false,
				maxItems: 1,
			});
		});

		it('tells null apart from missing values', () => {
			const validator = createValidator({
				required: ['label'],
				nullable: ['label', 'note', 'tag'],
				properties: {
					label: { type: 'string' },
					note: { type: 'string', default: 'hi', maxLength: 10 },
					tag: { type: 'string' },
				},
			});

			expect(accept(validator, { label: null })).toEqual({ label: null, note: 'hi' });
			expect(accept(validator, { label: 'x', note: null, tag: null })).toEqual({
				label: 'x',
				note: null,
				tag: null,
			});
			expect(reject(validator, { note: 'waytoolongvalue' })).toEqual([
				'missing_value at label',
				'invalid_string_length at note',
			]);
		});
	});

	describe('references', () => {
		const defs: Record<string, t.LexUserType> = {
			item: { type: 'object', required: ['value'], properties: { value: { type: 'string' } } },
		};

		it('follows refs', () => {
			const validator = createValidator(
				{
					required: ['item'],
					properties: {
						item: { type: 'ref', ref: '#item' },
						items: { type: 'array', items: { type: 'ref', ref: `${NSID}#item` } },
					},
				},
				{ defs },
			);

			expect(accept(validator, { item: { value: 'a' }, items: [{ value: 'b' }] })).toEqual({
				item: { value: 'a' },
				items: [{ value: 'b' }],
			});
			expect(reject(validator, { items: [{ value: 'b' }, { value: 1 }, {}] })).toEqual([
				'missing_value at item',
				'invalid_type at items.1.value',
				'missing_value at items.2.value',
			]);
		});

		it('follows recursive refs', () => {
			const validator = createValidator(
				{ properties: { node: { type: 'ref', ref: '#node' } } },
				{ defs: { node: { type: 'object', properties: { next: { type: 'ref', ref: '#node' } } } } },
			);

			expect(accept(validator, { node: { next: { next: {} } } })).toEqual({ node: { next: { next: {} } } });
			expect(reject(validator, { node: { next: { next: 1 } } })).toEqual(['invalid_type at node.next.next']);
		});

		it.each([
			['open', undefined],
			['closed', true],
		])('validates %s unions', (_name, closed) => {
			const validator = createValidator(
				{ properties: { entry: { type: 'union', refs: ['#item'], closed } } },
				{ defs },
			);

			const known = { entry: { $type: `${NSID}#item`, value: 'x' } };
			const unknown = { entry: { $type: `${NSID}#other`, value: 'x' } };

			expect(accept(validator, known)).toEqual(known);
			expect(reject(validator, { entry: { $type: `${NSID}#item` } })).toEqual([
				'missing_value at entry.value',
			]);

			if (closed) {
				expect(reject(validator, unknown)).toEqual(['invalid_variant at entry']);
			} else {
				expect(accept(validator, unknown)).toEqual(unknown);
			}
		});
	});

	describe('blobs', () => {
		const validator = createValidator({
			properties: { avatar: { type: 'blob', accept: ['image/*'], maxSize: 1000 } },
		});
		const avatar = { $type: 'blob', ref: { $link: CID }, mimeType: 'image/png', size: 1000 };
		const strict = { strict: true };

		it('accepts blobs within the constraints', () => {
			expect(accept(validator, { avatar }, strict)).toEqual({ avatar });
		});

		it.each([
			['the size', { ...avatar, size: 1001 }, 'invalid_blob_size'],
			['the MIME type', { ...avatar, mimeType: 'video/mp4' }, 'invalid_blob_mime_type'],
			['the format', { cid: CID, mimeType: 'image/png' }, 'invalid_type'],
		])('checks %s only when strict', (_name, blob, code) => {
			expect(reject(validator, { avatar: blob }, strict)).toEqual([`${code} at avatar`]);
			expect(run(validator, { avatar: blob }).ok).toBe(true);
		});
	});

	it('names the definition at fault if a lexicon is invalid', () => {
		expect(() => createValidator({ properties: { a: { type: 'integer', minimum: 2, maximum: 1 } } })).toThrow(
			`${NSID}/record/properties/a/minimum: minimum value can't be greater than maximum value`,
		);
	});
});
