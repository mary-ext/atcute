import type { AppBskyRichtextFacet } from '@atcute/bluesky';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { type Facet, type RichtextSegment, segmentize } from './index.ts';

const FAMILY = '👨‍👩‍👧‍👧';

const facet = <F>(byteStart: number, byteEnd: number, ...features: F[]): Facet<F> => ({
	index: { byteStart, byteEnd },
	features,
});

describe('segmentize', () => {
	it.each<[name: string, text: string, facets: Facet<string>[] | undefined, expected: [string, string[]?][]]>(
		[
			['undefined facets', 'hello', undefined, [['hello']]],
			['no facets', 'hello', [], [['hello']]],
			['empty text', '', [facet(0, 1, 'a')], []],
			['a facet over the entire text', 'hello', [facet(0, 5, 'a')], [['hello', ['a']]]],
			['a facet in the middle', 'hello', [facet(1, 3, 'a')], [['h'], ['el', ['a']], ['lo']]],
			[
				'adjacent facets',
				'hello',
				[facet(0, 2, 'a'), facet(2, 5, 'b')],
				[
					['he', ['a']],
					['llo', ['b']],
				],
			],
			['several features on a facet', 'hello', [facet(0, 5, 'a', 'b')], [['hello', ['a', 'b']]]],
			['a facet without features', 'hello', [facet(1, 3)], [['hello']]],
			['a facet that ends before it starts', 'abcd', [facet(4, 2, 'a')], [['abcd']]],
			['a zero-length facet', 'hello', [facet(2, 2, 'a')], [['he'], ['llo']]],
			['a facet past the end', 'hello', [facet(3, 99, 'a')], [['hel'], ['lo', ['a']]]],
			['a facet that starts past the end', 'hello', [facet(9, 12, 'a')], [['hello']]],
			// the second facet must not take characters past its own end
			['a facet inside another', 'hello', [facet(0, 4, 'a'), facet(2, 4, 'b')], [['hell', ['a']], ['o']]],
			[
				'a facet overlapping the end of another',
				'hello',
				[facet(0, 3, 'a'), facet(2, 5, 'b')],
				[['hel', ['a']], ['lo']],
			],
			[
				'multi-byte characters',
				`one${FAMILY} two${FAMILY} three${FAMILY} `,
				[facet(0, 28, 'a'), facet(29, 57, 'b'), facet(58, 88, 'c')],
				[[`one${FAMILY}`, ['a']], [' '], [`two${FAMILY}`, ['b']], [' '], [`three${FAMILY}`, ['c']], [' ']],
			],
			// a lone surrogate is encoded as U+FFFD, which takes 3 bytes instead of the 4 of a pair
			['a lone high surrogate', '\ud800X', [facet(3, 4, 'a')], [['\ud800'], ['X', ['a']]]],
		],
	)('handles %s', (_name, text, facets, expected) => {
		expect(segmentize(text, facets)).toEqual(expected.map(([text, features]) => ({ text, features })));
	});

	it('slices the same text as the encoded bytes', () => {
		const characters = ['a', 'b', ' ', 'é', 'ß', 'あ', '\u200d', '🦋', '👩'];
		const encoder = new TextEncoder();

		// a fixed linear congruential generator, so that a failure can be reproduced
		let seed = 1;
		const next = (max: number): number => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
			return (seed >>> 16) % max;
		};

		for (let i = 0; i < 300; i++) {
			const facets: Facet<string>[] = [];
			const expected: string[] = [];
			let text = '';

			for (let j = next(5); j >= 0; j--) {
				// long enough to reach the batched ASCII path
				const plain = 'a'.repeat(next(24)) + characters[next(characters.length)]!;
				const decorated = Array.from(
					{ length: 1 + next(20) },
					() => characters[next(characters.length)]!,
				).join('');

				const byteStart = encoder.encode(text + plain).length;
				facets.push(facet(byteStart, byteStart + encoder.encode(decorated).length, 'x'));
				expected.push(decorated);
				text += plain + decorated;
			}

			const segments = segmentize(text, facets);

			expect(segments.map((segment) => segment.text).join('')).toBe(text);
			expect(segments.filter((segment) => segment.features).map((segment) => segment.text)).toEqual(expected);
		}
	});
});

// besides their runtime assertions, these are checked when compiling
describe('feature types', () => {
	type BlueskyFeature = AppBskyRichtextFacet.Main['features'][number];

	it('infers Bluesky features', () => {
		const feature: BlueskyFeature = { $type: 'app.bsky.richtext.facet#tag', tag: 'a' };
		const facets: AppBskyRichtextFacet.Main[] = [facet(0, 5, feature)];
		const segments = segmentize('hello', facets);

		expect(segments).toEqual([{ text: 'hello', features: [feature] }]);
		expectTypeOf(segments).toEqualTypeOf<RichtextSegment<BlueskyFeature>[]>();
		expectTypeOf<AppBskyRichtextFacet.Main>().toExtend<Facet<BlueskyFeature>>();
	});

	it('falls back to unknown features', () => {
		const segments = segmentize('hello', undefined);

		expect(segments).toEqual([{ text: 'hello', features: undefined }]);
		expectTypeOf(segments).toEqualTypeOf<RichtextSegment[]>();
	});
});
