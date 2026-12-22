import { describe, expect, it } from 'vitest';

import RichtextBuilder, { type BakedRichtext } from './index.ts';

/** resolves facets back to the text they cover, from the encoded bytes */
const resolveFacets = ({ text, facets }: BakedRichtext) => {
	const bytes = new TextEncoder().encode(text);

	return facets.map(({ index, features }) => ({
		text: new TextDecoder().decode(bytes.subarray(index.byteStart, index.byteEnd)),
		features,
	}));
};

const tag = (name: string) => [{ $type: 'app.bsky.richtext.facet#tag', tag: name }];

describe('RichtextBuilder', () => {
	it('starts out empty', () => {
		expect(new RichtextBuilder().build()).toEqual({ text: '', facets: [] });
	});

	it('joins plain text without adding facets', () => {
		const builder = new RichtextBuilder().addText('hello').addText(' ').addText('world');

		expect(builder.build()).toEqual({ text: 'hello world', facets: [] });
	});

	it('adds links, mentions, and tags as facets', () => {
		const builder = new RichtextBuilder()
			.addText('hi ')
			.addMention('@bsky.app', 'did:plc:z72i7hdynmk6r22z27h6tvur')
			.addText(', see ')
			.addLink('this', 'https://example.com')
			.addText(' ')
			.addTag('#cool', 'cool');

		expect(builder.build()).toEqual({
			text: 'hi @bsky.app, see this #cool',
			facets: [
				{
					index: { byteStart: 3, byteEnd: 12 },
					features: [{ $type: 'app.bsky.richtext.facet#mention', did: 'did:plc:z72i7hdynmk6r22z27h6tvur' }],
				},
				{
					index: { byteStart: 18, byteEnd: 22 },
					features: [{ $type: 'app.bsky.richtext.facet#link', uri: 'https://example.com' }],
				},
				{
					index: { byteStart: 23, byteEnd: 28 },
					features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'cool' }],
				},
			],
		});
	});

	it('measures offsets in UTF-8 bytes', () => {
		const builder = new RichtextBuilder()
			.addText('é あ ')
			.addTag('#🦋', 'butterfly')
			.addTag('#蝶', 'chou')
			.addText(' 👨‍👩‍👧‍👧 ')
			.addTag('#family', 'family');

		expect(resolveFacets(builder.build())).toEqual([
			{ text: '#🦋', features: tag('butterfly') },
			{ text: '#蝶', features: tag('chou') },
			{ text: '#family', features: tag('family') },
		]);
	});

	it('does not share later changes between clones', () => {
		const original = new RichtextBuilder().addText('a').addTag('#b', 'b');
		const clone = original.clone();
		const before = original.build();

		expect(clone.build()).toEqual(before);

		clone.addText('c').addTag('#d', 'd');
		expect(original.build()).toEqual(before);

		original.addText('e');
		expect(clone.text).toBe('a#bc#d');
		expect(clone.facets).toHaveLength(2);
	});
});
