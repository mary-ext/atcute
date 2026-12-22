import { toBytes } from '@atcute/cbor';

import { describe, expect, it } from 'vitest';

import { expectIssues, expectValid, getErrorMessage } from '../_test-util/validation.ts';

import * as v from './index.ts';

const CID = 'bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a';

describe('literal()', () => {
	it.each([['bob'], [1], [true]])('accepts only %j', (expected) => {
		const schema = v.literal(expected);

		expectValid(schema, expected);
		for (const input of ['alice', String(expected) + ' ', 0, 2, false, null, undefined, {}]) {
			expectIssues(schema, input, [{ code: 'invalid_literal', expected: [expected], path: [] }]);
		}
	});

	it('does not convert between types', () => {
		expect(v.is(v.literal(1), '1')).toBe(false);
		expect(v.is(v.literal('1'), 1)).toBe(false);
		expect(v.is(v.literal(1), true)).toBe(false);
	});
});

describe('literalEnum()', () => {
	it.each([[['alice', 'bob', 'eris']], [[1, 2, 3]]])('accepts only members of %j', (expected) => {
		const schema = v.literalEnum(expected);

		for (const input of expected) {
			expectValid(schema, input);
		}
		for (const input of ['mallory', 0, 4, false, null, undefined]) {
			expectIssues(schema, input, [{ code: 'invalid_literal', expected, path: [] }]);
		}
	});

	it('does not convert between types', () => {
		expect(v.is(v.literalEnum([1, 2]), '1')).toBe(false);
	});

	it('lists the members in the error', () => {
		expect(getErrorMessage(v.literal('bob'), 'mallory')).toBe('invalid_literal at . (expected "bob")');
		expect(getErrorMessage(v.literalEnum(['alice', 'bob', 'eris']), 'mallory')).toBe(
			'invalid_literal at . (expected "alice", "bob" or "eris")',
		);
	});
});

describe('types', () => {
	it.each<[name: string, schema: v.BaseSchema, type: string, valid: unknown[], invalid: unknown[]]>([
		['boolean', v.boolean(), 'boolean', [false, true], [0, 1, '', 'hello', null]],
		[
			'integer',
			v.integer(),
			'integer',
			[0, 1, -2, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER],
			[1.23, Number.MAX_SAFE_INTEGER + 1, Number.MIN_SAFE_INTEGER - 1, NaN, Infinity, false, '', '1', null],
		],
		['string', v.string(), 'string', ['', 'hello'], [false, true, 0, 1, null, {}]],
		['unknown', v.unknown(), 'unknown', [{ hello: 'world' }, {}], ['hello', 123, null, undefined]],
		[
			'bytes',
			v.bytes(),
			'bytes',
			[
				{ $bytes: 'a2VsaW5jaQ==' },
				{ $bytes: 'YnVubnk=' },
				{ $bytes: '' },
				toBytes(new Uint8Array([1, 2, 3])),
			],
			[
				123,
				{ $bytes: 'a2VsaW5jaQ===' },
				{ $bytes: 'a2VsaW5jaQ=' },
				{ $bytes: 'a2VsaW5j@Q==' },
				{ $bytes: 'a2Vs aW5jaQ==' },
				{ $bytes: '=' },
				{ $bytes: '!' },
			],
		],
		['cid-link', v.cidLink(), 'cid-link', [{ $link: CID }], [123, { $link: '' }]],
	])('validates %s', (_name, schema, type, valid, invalid) => {
		for (const input of valid) {
			expectValid(schema, input);
		}

		for (const input of invalid) {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- paired with the schema above
			expectIssues(schema, input, [{ code: 'invalid_type', expected: type, path: [] } as v.Issue]);
			expect(getErrorMessage(schema, input)).toBe(`invalid_type at . (expected ${type})`);
		}
	});
});

describe('nullable()', () => {
	it('accepts null besides the wrapped type', () => {
		const schema = v.nullable(v.string());

		expectValid(schema, 'abc');
		expectValid(schema, null);

		expect(v.is(schema, undefined)).toBe(false);
		expect(v.is(schema, 123)).toBe(false);
	});
});

describe('optional()', () => {
	it('fills in the default for undefined', () => {
		let count = 0;

		expect(v.parse(v.optional(v.integer()), undefined)).toBe(undefined);
		expect(v.parse(v.optional(v.integer(), 234), undefined)).toBe(234);

		const counter = v.optional(v.integer(), () => ++count);
		expect(v.parse(counter, undefined)).toBe(1);
		expect(v.parse(counter, undefined)).toBe(2);
	});

	it.each([
		['no default', v.optional(v.integer())],
		['a default', v.optional(v.integer(), 234)],
	])('validates other values with %s', (_name, schema) => {
		expectValid(schema, 123);
		expect(v.is(schema, null)).toBe(false);
		expect(v.is(schema, 'abc')).toBe(false);
	});
});

describe('string formats', () => {
	// each format's syntax is tested along with its validator in `syntax/`
	it.each<[format: v.StringFormat, schema: v.BaseSchema, valid: string, invalid: string]>([
		['at-identifier', v.actorIdentifierString(), 'alice.bsky.social', 'invalid'],
		['at-uri', v.resourceUriString(), 'at://alice.bsky.social', 'https://example.com'],
		['cid', v.cidString(), CID, 'invalid'],
		['datetime', v.datetimeString(), '1985-04-12T23:20:50.123Z', '1985-04-12'],
		['did', v.didString(), 'did:web:example.com', 'alice.bsky.social'],
		['handle', v.handleString(), 'alice.bsky.social', 'did:web:example.com'],
		['language', v.languageCodeString(), 'pt-BR', 'j'],
		['nsid', v.nsidString(), 'com.example.fooBar', 'example.com'],
		['record-key', v.recordKeyString(), 'literal:self', 'invalid/key'],
		[
			'space-ref',
			v.spaceRefString(),
			'at:space/did:plc:asdf123/com.example.group/default',
			'at://did:plc:asdf123/com.example.group/default',
		],
		['tid', v.tidString(), '3jzfcijpj2z2a', 'self'],
		['uri', v.genericUriString(), 'dns:example.com', 'example.com'],
	])('validates %s', (format, schema, valid, invalid) => {
		expectValid(schema, valid);
		expectIssues(schema, invalid, [{ code: 'invalid_string_format', expected: format, path: [] }]);
		expect(getErrorMessage(schema, invalid)).toBe(
			`invalid_string_format at . (expected a ${format} formatted string)`,
		);

		expect(v.is(schema, null)).toBe(false);
	});
});
