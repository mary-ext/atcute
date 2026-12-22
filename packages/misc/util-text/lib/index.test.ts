import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getGraphemeLength, isGraphemeLengthInRange } from './index.ts';

const inputs = [
	{ label: 'ascii', text: 'hello world', expected: 11 },
	{ label: 'empty', text: '', expected: 0 },
	{ label: 'emoji', text: 'hello \u{1F600} world', expected: 13 },
	{ label: 'ZWJ family', text: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}', expected: 1 },
	{ label: 'flags', text: '\u{1F1FA}\u{1F1F8}', expected: 1 },
	{ label: 'combining', text: 'e\u0301', expected: 1 },
	{ label: 'CRLF', text: 'a\r\nb', expected: 3 },
	{ label: 'hangul', text: '\uAC00\uB098\uB2E4', expected: 3 },
	{ label: 'hangul run', text: '\uD55C'.repeat(10), expected: 10 },
	{ label: 'hangul LV + V jamo', text: '\uAC00\u1161', expected: 1 },
	{ label: 'hangul LVT + T jamo', text: '\uAC01\u11A8', expected: 1 },
	{ label: 'hangul syllable + combining', text: '\uAC00\u0301', expected: 1 },
	{ label: 'hangul split by ascii', text: '\uAC00a\uB098', expected: 3 },
	// Latin-1 Extended_Pictographic (©, ®) joining via GB11 ZWJ
	{ label: 'ZWJ + copyright', text: '\u{1F600}\u200D\u00A9', expected: 1 },
	{ label: 'ZWJ + registered', text: '\u{1F600}\u200D\u00AE', expected: 1 },
	{ label: 'copyright + ZWJ + emoji', text: '\u00A9\u200D\u{1F600}', expected: 1 },
	// Indic conjuncts (GB9c) and Prepend (GB9b)
	{ label: 'devanagari conjunct', text: '\u0915\u094D\u0937', expected: 1 },
	{ label: 'prepend + ascii', text: '\u0600a', expected: 1 },
	// precomposed latin-1 takes the non-ASCII exact path: each code unit is its own cluster
	{ label: 'latin-1 precomposed', text: 'caf\u00E9 r\u00E9sum\u00E9', expected: 11 },
	{ label: 'latin-1 high', text: '\u00FF\u00C0\u00E9', expected: 3 },
];

it.each(inputs)('getGraphemeLength: $label', ({ text, expected }) => {
	expect(getGraphemeLength(text)).toBe(expected);
});

it('isGraphemeLengthInRange', () => {
	expect(isGraphemeLengthInRange('hello', 0, 10)).toBe(true);
	expect(isGraphemeLengthInRange('hello', 1, 5)).toBe(true);
	expect(isGraphemeLengthInRange('', 1, 5)).toBe(false);
	expect(isGraphemeLengthInRange('', 0, 0)).toBe(true);
	expect(isGraphemeLengthInRange('', 0, -1)).toBe(false);
	expect(isGraphemeLengthInRange('a', 1, 0)).toBe(false);
	expect(isGraphemeLengthInRange('hello', 0, 4)).toBe(false);
	expect(isGraphemeLengthInRange('hello', 6, 10)).toBe(false);
	expect(isGraphemeLengthInRange('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 0, 1)).toBe(true);
	expect(isGraphemeLengthInRange('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 1, 1)).toBe(true);

	// latin-1 exercises the non-ASCII exact path (no segmentation)
	expect(isGraphemeLengthInRange('caf\u00E9', 4, 4)).toBe(true);
	expect(isGraphemeLengthInRange('caf\u00E9 r\u00E9sum\u00E9', 0, 5)).toBe(false);
});

// #region Unicode conformance tests (GraphemeBreakTest.txt)

/** parses GraphemeBreakTest.txt into test cases */
const parseGraphemeBreakTest = (path: string): { text: string; clusters: number; line: number }[] => {
	const raw = readFileSync(path, 'utf-8');
	const cases: { text: string; clusters: number; line: number }[] = [];

	for (const [i, line] of raw.split('\n').entries()) {
		const content = line.split('#')[0]!.trim();
		if (!content) {
			continue;
		}

		// format: ÷ 0020 × 0308 ÷ 0020 ÷
		// ÷ = break, × = no break
		const tokens = content.split(/\s+/);
		let codepoints = '';
		let clusters = 0;

		for (const token of tokens) {
			if (token === '\u00F7') {
				// ÷ = break
				clusters++;
			} else if (token === '\u00D7') {
				// × = no break
			} else {
				// hex codepoint
				codepoints += String.fromCodePoint(parseInt(token, 16));
			}
		}

		// leading ÷ counts as a break but doesn't represent a cluster boundary,
		// trailing ÷ is end-of-text. cluster count = breaks - 1
		cases.push({ text: codepoints, clusters: clusters - 1, line: i + 1 });
	}

	return cases;
};

const conformanceCases = parseGraphemeBreakTest(
	path.join(import.meta.dirname, '../src/unicode/data/GraphemeBreakTest.txt'),
);

describe('Unicode GraphemeBreakTest conformance (js)', () => {
	it.each(conformanceCases)('line $line', ({ text, clusters }) => {
		expect(getGraphemeLength(text)).toBe(clusters);
	});
});

// #endregion
