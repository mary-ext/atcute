import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { dohJsonTxtResult } from './doh-json.ts';

const parseTxtAnswers = (answers: Array<{ name: string; type: number; TTL: number; data: string }>) => {
	return v.parse(dohJsonTxtResult, {
		Status: 0,
		TC: false,
		RD: true,
		RA: true,
		AD: false,
		CD: false,
		Question: [{ name: '_lexicon.example.com.', type: 16 }],
		Answer: answers,
	}).Answer;
};

const parseTxtData = (data: string): string => {
	const answers = parseTxtAnswers([
		{
			name: '_lexicon.example.com.',
			type: 16,
			TTL: 300,
			data,
		},
	]);

	return answers[0]!.data;
};

describe('dohJsonTxtResult', () => {
	it('filters out non-TXT answers and preserves TXT records', () => {
		const answers = parseTxtAnswers([
			{ name: '_lexicon.example.com.', type: 5, TTL: 60, data: 'alias.example.com.' },
			{ name: '_lexicon.example.com.', type: 16, TTL: 300, data: '"did=did:plc:abc"' },
		]);

		expect(answers).toEqual([{ name: '_lexicon.example.com.', type: 16, TTL: 300, data: 'did=did:plc:abc' }]);
	});

	it('unquotes single and multi-string quoted TXT values', () => {
		expect(parseTxtData('"did=did:plc:abc"')).toBe('did=did:plc:abc');
		expect(parseTxtData('"did=did:plc:" "ia76kvnndjutgedggx2ibrem"')).toBe(
			'did=did:plc:ia76kvnndjutgedggx2ibrem',
		);
		expect(parseTxtData('"a"   "b"\t"c"')).toBe('abc');
		expect(parseTxtData('""')).toBe('');
	});

	it('unescapes RFC 1035 escapes inside quoted TXT strings', () => {
		expect(parseTxtData('"hello \\"world\\""')).toBe('hello "world"');
		expect(parseTxtData('"back\\\\slash"')).toBe('back\\slash');
		expect(parseTxtData('"a\\032b\\033" "c\\"d"')).toBe('a b!c"d');
	});

	it('leaves unquoted and malformed TXT strings unchanged', () => {
		expect(parseTxtData('did=did:plc:abc')).toBe('did=did:plc:abc');
		expect(parseTxtData('"a\\999b"')).toBe('"a\\999b"');
		expect(parseTxtData('"unterminated')).toBe('"unterminated');
		expect(parseTxtData('"a" trailing')).toBe('"a" trailing');
		expect(parseTxtData('"trailing-escape\\')).toBe('"trailing-escape\\');
	});
});
