import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
	getGraphemeLength as getGraphemeLengthNode,
	hasNative,
	isGraphemeLengthInRange as isGraphemeLengthInRangeNode,
} from './index.node.ts';
import { getGraphemeLength, isGraphemeLengthInRange } from './index.ts';

// the native binding copies into a 4096-unit stack buffer and only heap-allocates beyond that, so
// these cover both sides of that boundary. non-ASCII keeps the JS wrapper from short-circuiting
// before the native call, and BMP (1 unit) vs astral (2 units) graphemes exercise both buffer paths.
const STACK_BUF_MAX = 4096;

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
	// short precomposed latin-1 short-circuits in the wrapper; the long one (>24 units) forces the
	// native path to also count latin-1 correctly
	{ label: 'latin-1 short', text: 'caf\u00E9 r\u00E9sum\u00E9', expected: 11 },
	{ label: 'latin-1 long (native)', text: 'caf\u00E9 '.repeat(10), expected: 50 },
	// Latin-1 Extended_Pictographic (©, ®) joining via GB11 ZWJ
	{ label: 'ZWJ + copyright', text: '\u{1F600}\u200D\u00A9', expected: 1 },
	{ label: 'ZWJ + registered', text: '\u{1F600}\u200D\u00AE', expected: 1 },
	{ label: 'copyright + ZWJ + emoji', text: '\u00A9\u200D\u{1F600}', expected: 1 },
	// Indic conjuncts (GB9c) and Prepend (GB9b)
	{ label: 'devanagari conjunct', text: '\u0915\u094D\u0937', expected: 1 },
	{ label: 'prepend + ascii', text: '\u0600a', expected: 1 },
	{ label: 'stack boundary -1', text: '\u3042'.repeat(STACK_BUF_MAX - 1), expected: STACK_BUF_MAX - 1 },
	{ label: 'stack boundary', text: '\u3042'.repeat(STACK_BUF_MAX), expected: STACK_BUF_MAX },
	{ label: 'stack boundary +1', text: '\u3042'.repeat(STACK_BUF_MAX + 1), expected: STACK_BUF_MAX + 1 },
	{ label: 'long bmp (heap)', text: '\u3042'.repeat(5000), expected: 5000 },
	{ label: 'long astral (heap)', text: '\u{1F600}'.repeat(5000), expected: 5000 },
];

it('getGraphemeLength', () => {
	for (const { text, expected } of inputs) {
		expect(getGraphemeLength(text)).toBe(expected);
	}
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
});

describe.skipIf(!hasNative)('native', () => {
	it('getGraphemeLength', () => {
		for (const { text, expected } of inputs) {
			expect(getGraphemeLengthNode(text)).toBe(expected);
		}
	});

	it('isGraphemeLengthInRange', () => {
		expect(isGraphemeLengthInRangeNode('hello', 0, 10)).toBe(true);
		expect(isGraphemeLengthInRangeNode('hello', 1, 5)).toBe(true);
		expect(isGraphemeLengthInRangeNode('', 1, 5)).toBe(false);
		expect(isGraphemeLengthInRangeNode('', 0, 0)).toBe(true);
		expect(isGraphemeLengthInRangeNode('', 0, -1)).toBe(false);
		expect(isGraphemeLengthInRangeNode('a', 1, 0)).toBe(false);
		expect(isGraphemeLengthInRangeNode('hello', 0, 4)).toBe(false);
		expect(isGraphemeLengthInRangeNode('hello', 6, 10)).toBe(false);
		expect(isGraphemeLengthInRangeNode('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 0, 1)).toBe(true);
		expect(isGraphemeLengthInRangeNode('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', 1, 1)).toBe(true);

		// adaptive prefix copy boundary: string exceeds initial prefix cap (max + max/2 + 32)
		// while still being within range (single giant cluster or exact grapheme count)
		const midCluster = 'a' + '\u0301'.repeat(200);
		expect(isGraphemeLengthInRangeNode(midCluster, 1, 50)).toBe(true);
		expect(isGraphemeLengthInRangeNode(midCluster, 2, 50)).toBe(false);
		const adaptiveSplit = 'a'.repeat(104) + '\u{1F44B}\u{1F3FB}';
		expect(isGraphemeLengthInRangeNode(adaptiveSplit, 105, 105)).toBe(true);
		expect(isGraphemeLengthInRangeNode(adaptiveSplit, 0, 50)).toBe(false);

		// long strings exercise the native heap path past the 4096-unit stack buffer; non-ASCII and a
		// non-trivial min/max keep the JS wrapper from short-circuiting before the native call
		const longBmp = '\u3042'.repeat(5000); // 5000 graphemes across 5000 utf16 units
		expect(isGraphemeLengthInRangeNode(longBmp, 0, 300)).toBe(false);
		expect(isGraphemeLengthInRangeNode(longBmp, 0, 4999)).toBe(false);
		expect(isGraphemeLengthInRangeNode(longBmp, 5000, 5000)).toBe(true);
		expect(isGraphemeLengthInRangeNode('\u{1F600}'.repeat(5000), 0, 300)).toBe(false);

		// an overflowing string that is a single cluster must not be rejected from its prefix
		const giantCluster = 'a' + '́'.repeat(5000); // 1 grapheme across 5001 utf16 units
		expect(isGraphemeLengthInRangeNode(giantCluster, 0, 1)).toBe(true);
		expect(isGraphemeLengthInRangeNode(giantCluster, 1, 1)).toBe(true);

		// a surrogate pair split at the 4096-unit prefix boundary must not over-count and reject:
		// 4092 ASCII + wave + skin-tone modifier = 4093 graphemes, the modifier pair straddling it
		const splitBoundary = 'a'.repeat(4092) + '👋🏻';
		expect(isGraphemeLengthInRangeNode(splitBoundary, 4093, 4093)).toBe(true);
		expect(isGraphemeLengthInRangeNode(splitBoundary, 0, 4092)).toBe(false);
	});

	it('getGraphemeLength safely fails on invalid input', () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		const getGraphemeLengthNodeAny = getGraphemeLengthNode as any;

		expect(() => getGraphemeLengthNodeAny(1337)).toThrow(TypeError);
		expect(() => getGraphemeLengthNodeAny(new Uint8Array(10))).toThrow(TypeError);
		expect(() => getGraphemeLengthNodeAny(null)).toThrow(TypeError);
		expect(() => getGraphemeLengthNodeAny()).toThrow(TypeError);
	});

	it('isGraphemeLengthInRangeNode safely fails on invalid input', () => {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		const isGraphemeLengthInRangeNodeAny = isGraphemeLengthInRangeNode as any;

		const invalidArg1 = [1337, new Uint8Array(10), null];
		const invalidArg2 = ['wow', new Uint8Array(10), null];
		const invalidArg3 = ['wow', new Uint8Array(10), null];

		for (const arg1 of invalidArg1) {
			for (const arg2 of invalidArg2) {
				for (const arg3 of invalidArg3) {
					expect(() => isGraphemeLengthInRangeNodeAny('wow', 0, arg3)).toThrow(TypeError);
					expect(() => isGraphemeLengthInRangeNodeAny('wow', arg2, arg3)).toThrow(TypeError);
					expect(() => isGraphemeLengthInRangeNodeAny(arg1, 0, arg3)).toThrow(TypeError);
					expect(() => isGraphemeLengthInRangeNodeAny(arg1, arg2, arg3)).toThrow(TypeError);
				}

				expect(() => isGraphemeLengthInRangeNodeAny(arg1, arg2, 4096)).toThrow(TypeError);
				expect(() => isGraphemeLengthInRangeNodeAny(arg1, arg2)).toThrow(TypeError);
			}

			expect(() => isGraphemeLengthInRangeNodeAny(arg1, 0)).toThrow(TypeError);
			expect(() => isGraphemeLengthInRangeNodeAny(arg1)).toThrow(TypeError);
		}

		expect(() => isGraphemeLengthInRangeNodeAny()).toThrow(TypeError);
		expect(() => isGraphemeLengthInRangeNodeAny('wow')).toThrow(TypeError);
		expect(() => isGraphemeLengthInRangeNodeAny('wow', 0)).toThrow(TypeError);
	});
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

const conformanceCases = parseGraphemeBreakTest('src/unicode/data/GraphemeBreakTest.txt');

describe('Unicode GraphemeBreakTest conformance (js)', () => {
	it.each(conformanceCases)('line $line', ({ text, clusters }) => {
		expect(getGraphemeLength(text)).toBe(clusters);
	});
});

describe.skipIf(!hasNative)('Unicode GraphemeBreakTest conformance (native)', () => {
	it.each(conformanceCases)('line $line', ({ text, clusters }) => {
		expect(getGraphemeLengthNode(text)).toBe(clusters);
	});
});

// #endregion
