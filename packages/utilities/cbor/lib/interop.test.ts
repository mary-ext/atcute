import { readFileSync } from 'node:fs';

import * as CID from '@atcute/cid';
import { fromBase64 } from '@atcute/multibase';

import { describe, expect, it } from 'vitest';

import { decode, encode } from './index.ts';

const readVectors = <T>(name: string): T[] => {
	return JSON.parse(readFileSync(new URL(`../fixtures/data-model/${name}.json`, import.meta.url), 'utf8'));
};

describe('data model', () => {
	it.each(readVectors<{ json: unknown; cbor_base64: string; cid: string }>('data-model-fixtures'))(
		'converts between JSON and CBOR: $cid',
		({ json, cbor_base64, cid }) => {
			const cbor = fromBase64(cbor_base64);

			expect(encode(json)).toEqual(cbor);
			expect(JSON.parse(JSON.stringify(decode(cbor)))).toEqual(json);
			expect(CID.toString(CID.createSync(CID.CODEC_DCBOR, cbor))).toBe(cid);
		},
	);

	it.each(readVectors<{ note: string; json: unknown }>('data-model-valid'))(
		'round-trips a $note',
		({ json }) => {
			expect(decode(encode(json))).toEqual(json);
		},
	);

	// the others are about records and blobs, which this codec doesn't validate
	const MALFORMED = new Set([
		'bytes with wrong field type',
		'link with wrong field type',
		'link with bogus CID',
	]);

	it.each(
		readVectors<{ note: string; json: unknown }>('data-model-invalid').filter(({ note }) =>
			MALFORMED.has(note),
		),
	)('rejects a $note', ({ json }) => {
		expect(() => encode(json)).toThrow();
	});
});

// CIDs assigned by the PDS hosting these records
describe('published records', () => {
	it.each([
		[
			'bafyreicbb3p4hmtm7iw3k7kiydzqp7qhufq3jdc5sbc4gxa4mxqd6bywba',
			{
				$type: 'app.bsky.feed.post',
				createdAt: '2024-08-13T01:16:06.453Z',
				embed: {
					$type: 'app.bsky.embed.images',
					images: [
						{
							alt: 'a photoshopped picture of kit with a microphone. kit is saying "meow"',
							aspectRatio: { height: 885, width: 665 },
							image: {
								$type: 'blob',
								ref: { $link: 'bafkreic6hvmy3ymbo25wxsvylu77r57uwhtnviu7vmhfsns3ab4xfal5ou' },
								mimeType: 'image/jpeg',
								size: 645553,
							},
						},
					],
				},
				langs: ['en'],
				text: 'exclusively on bluesky',
			},
		],
		[
			'bafyreiarjuvb3oppjnouaiasitt2tekkhhge6qsd4xegutblzgmihmnrhi',
			{
				$type: 'app.bsky.feed.post',
				createdAt: '2025-01-02T23:29:41.149Z',
				embed: {
					$type: 'app.bsky.embed.images',
					images: [
						{
							alt: '',
							aspectRatio: { height: 2000, width: 1500 },
							image: {
								$type: 'blob',
								ref: { $link: 'bafkreibdqy5qcefkcuvopnkt2tip5wzouscmp6duz377cneknktnsgfewe' },
								mimeType: 'image/jpeg',
								size: 531257,
							},
						},
					],
				},
				facets: [
					{
						features: [{ $type: 'app.bsky.richtext.facet#tag', tag: '写真' }],
						index: { byteEnd: 109, byteStart: 100 },
					},
					{
						features: [{ $type: 'app.bsky.richtext.facet#tag', tag: '日の出' }],
						index: { byteEnd: 122, byteStart: 110 },
					},
					{
						features: [{ $type: 'app.bsky.richtext.facet#tag', tag: '日常' }],
						index: { byteEnd: 132, byteStart: 123 },
					},
					{
						features: [{ $type: 'app.bsky.richtext.facet#tag', tag: 'キリトリセカイ' }],
						index: { byteEnd: 157, byteStart: 133 },
					},
				],
				langs: ['ja'],
				text: 'おはようございます☀️\n今日の日の出です\n寒かったけど綺麗でしたよ✨\n\n＃写真\n＃日の出\n＃日常\n＃キリトリセカイ',
			},
		],
	])('hashes to %s', (cid, record) => {
		expect(CID.toString(CID.createSync(CID.CODEC_DCBOR, encode(record)))).toBe(cid);
	});
});
