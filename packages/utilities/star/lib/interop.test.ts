// vendored from tangled:microcosm.blue/star@41bdec1 (interop/*-star-fixtures.json)

import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { fromUint8Array } from './reader.ts';
import { fromStream } from './streamed-reader.ts';
import type { StarMeta } from './types.ts';
import { writeStarStream } from './writer.ts';

interface ValidFixture {
	comment: string;
	star_hex: string;
	decoded: {
		meta: StarMeta;
		pairs: { key_hex: string; value_hex: string }[];
	};
}

interface InvalidFixture {
	comment: string;
	star_hex: string;
}

const VALID_FIXTURES: ValidFixture[] = [
	{
		comment: 'minimal: empty-string $type, no pairs',
		star_hex: '2A6C010008A16524747970656000',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [],
		},
	},
	{
		comment: 'empty-string $type, one empty-key/empty-val',
		star_hex: '2A6C010008A16524747970656001000000',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [
				{
					key_hex: '',
					value_hex: '',
				},
			],
		},
	},
	{
		comment: 'empty-string $type, two empty-key/empty-val pairs',
		star_hex: '2A6C010008A16524747970656001000001000000',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [
				{
					key_hex: '',
					value_hex: '',
				},
				{
					key_hex: '',
					value_hex: '',
				},
			],
		},
	},
	{
		comment: 'short non-empty $type, no pairs',
		star_hex: '2A6C01000BA16524747970656361626300',
		decoded: {
			meta: {
				$type: 'abc',
			},
			pairs: [],
		},
	},
	{
		comment: 'non-ascii $type is allowed (if discouraged)',
		star_hex: '2A6C01000BA165247479706563E2988500',
		decoded: {
			meta: {
				$type: '★',
			},
			pairs: [],
		},
	},
	{
		comment: 'non-http-friendly utf-8 $type is allowed (if discouraged)',
		star_hex: '2A6C01000EA1652474797065666120622F220000',
		decoded: {
			meta: {
				$type: 'a b/"\u0000',
			},
			pairs: [],
		},
	},
	{
		comment: 'additional meta key, no pairs',
		star_hex: '2A6C010017A2652474797065636162636662616E616E61646C6F616600',
		decoded: {
			meta: {
				$type: 'abc',
				banana: 'loaf',
			},
			pairs: [],
		},
	},
	{
		comment: 'additional meta key with $-prefix, no pairs',
		star_hex: '2A6C010013A26524747970656361626366246F746865720100',
		decoded: {
			meta: {
				$type: 'abc',
				$other: 1,
			},
			pairs: [],
		},
	},
	{
		comment: 'multi-byte meta varint length prefix',
		star_hex:
			'2A6C01008001A2652474797065606666696C6C6572786F44444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444400',
		decoded: {
			meta: {
				$type: '',
				filler:
					'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
			},
			pairs: [],
		},
	},
	{
		comment: 'structured meta values are allowed',
		star_hex: '2A6C010010A26361727280652474797065636162630101AA01BB00',
		decoded: {
			meta: {
				$type: 'abc',
				arr: [],
			},
			pairs: [
				{
					key_hex: 'AA',
					value_hex: 'BB',
				},
			],
		},
	},
	{
		comment: 'non-empty $type, empty key/nul byte val',
		star_hex: '2A6C01000BA1652474797065636162630100010000',
		decoded: {
			meta: {
				$type: 'abc',
			},
			pairs: [
				{
					key_hex: '',
					value_hex: '00',
				},
			],
		},
	},
	{
		comment: 'non-empty $type, nul byte key/empty val',
		star_hex: '2A6C01000BA1652474797065636162630101000000',
		decoded: {
			meta: {
				$type: 'abc',
			},
			pairs: [
				{
					key_hex: '00',
					value_hex: '',
				},
			],
		},
	},
	{
		comment: 'biggest single-byte key prefix (=varint 127)',
		star_hex:
			'2A6C010008A165247479706560017F444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444440000',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [
				{
					key_hex:
						'44444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444',
					value_hex: '',
				},
			],
		},
	},
	{
		comment: 'smallest two-byte key prefix (=varint 128)',
		star_hex:
			'2A6C010008A16524747970656001800144444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444440000',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [
				{
					key_hex:
						'4444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444',
					value_hex: '',
				},
			],
		},
	},
	{
		comment: 'biggest single-byte val prefix (=varint 127)',
		star_hex:
			'2A6C010008A16524747970656001007F4444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444400',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [
				{
					key_hex: '',
					value_hex:
						'44444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444',
				},
			],
		},
	},
	{
		comment: 'smallest two-byte val prefix (=varint 128)',
		star_hex:
			'2A6C010008A16524747970656001008001444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444400',
		decoded: {
			meta: {
				$type: '',
			},
			pairs: [
				{
					key_hex: '',
					value_hex:
						'4444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444444',
				},
			],
		},
	},
	{
		comment: 'a few non-empty pairs',
		star_hex: '2A6C01000BA1652474797065636162630101AA01BB0102CCDD02EEFF00',
		decoded: {
			meta: {
				$type: 'abc',
			},
			pairs: [
				{
					key_hex: 'AA',
					value_hex: 'BB',
				},
				{
					key_hex: 'CCDD',
					value_hex: 'EEFF',
				},
			],
		},
	},
	{
		comment: 'non-sorted key order (format is ordered, not sorted)',
		star_hex: '2A6C01000BA1652474797065636162630101FF000101AA0000',
		decoded: {
			meta: {
				$type: 'abc',
			},
			pairs: [
				{
					key_hex: 'FF',
					value_hex: '',
				},
				{
					key_hex: 'AA',
					value_hex: '',
				},
			],
		},
	},
	{
		comment: 'duplicate non-empty keys are allowed',
		star_hex: '2A6C01000BA1652474797065636162630101AA01BB0101AA01CC00',
		decoded: {
			meta: {
				$type: 'abc',
			},
			pairs: [
				{
					key_hex: 'AA',
					value_hex: 'BB',
				},
				{
					key_hex: 'AA',
					value_hex: 'CC',
				},
			],
		},
	},
];

const INVALID_FIXTURES: InvalidFixture[] = [
	{
		comment: 'missing magic (empty)',
		star_hex: '',
	},
	{
		comment: 'missing magic',
		star_hex: '08A16524747970656000',
	},
	{
		comment: 'magic only (meta with $type is required)',
		star_hex: '2A6C0100',
	},
	{
		comment: 'truncated magic',
		star_hex: '2A6C01',
	},
	{
		comment: 'wrong magic (0x01 instead of nul fourth byte)',
		star_hex: '2A6C010108A16524747970656000',
	},
	{
		comment: 'truncated within meta length prefix',
		star_hex: '2A6C010080',
	},
	{
		comment: 'zero-sized meta',
		star_hex: '2A6C01000000',
	},
	{
		comment: 'non-map meta (int 1)',
		star_hex: '2A6C0100010100',
	},
	{
		comment: 'non-map meta (array)',
		star_hex: '2A6C0100018000',
	},
	{
		comment: 'missing meta $type',
		star_hex: '2A6C010001A000',
	},
	{
		comment: 'non-string meta $type value',
		star_hex: '2A6C010008A16524747970650100',
	},
	{
		comment: 'non-string meta key (invalid drisl)',
		star_hex: '2A6C01000AA201606524747970656000',
	},
	{
		comment: 'duplicate meta $type key (invalid drisl)',
		star_hex: '2A6C01000FA2652474797065606524747970656000',
	},
	{
		comment: 'non-canonical meta serialization',
		star_hex: '2A6C01000BA265247479706560617E6000',
	},
	{
		comment: 'meta with too-short length prefix',
		star_hex: '2A6C010007A16524747970656000',
	},
	{
		comment: 'meta with trailing nul padding',
		star_hex: '2A6C010009A1652474797065600000',
	},
	{
		comment: 'meta shorter than its length with no padding or data following',
		star_hex: '2A6C010009A165247479706560',
	},
	{
		comment: 'non-canonical meta length prefix',
		star_hex: '2A6C01008800A16524747970656000',
	},
	{
		comment: '>9-byte meta length prefix (should reject the varint, not OOM)',
		star_hex: '2A6C010080808080808080808001A16524747970656000',
	},
	{
		comment: 'invalid control byte following meta',
		star_hex: '2A6C010008A16524747970656002000000',
	},
	{
		comment: 'missing terminating null byte',
		star_hex: '2A6C010008A165247479706560',
	},
	{
		comment: 'double terminating null byte',
		star_hex: '2A6C010008A1652474797065600000',
	},
	{
		comment: 'non-null byte after terminator',
		star_hex: '2A6C010008A1652474797065600001',
	},
	{
		comment: 'empty key no value',
		star_hex: '2A6C010008A1652474797065600100',
	},
	{
		comment: 'truncated before key content',
		star_hex: '2A6C010008A1652474797065600101',
	},
	{
		comment: 'truncated multi-byte key length prefix',
		star_hex: '2A6C010008A1652474797065600180',
	},
	{
		comment: 'truncated mid-key content',
		star_hex: '2A6C010008A1652474797065600103AA',
	},
	{
		comment: 'non-canonical varint zero-length key prefix',
		star_hex: '2A6C010008A1652474797065600180000000',
	},
	{
		comment: 'non-canonical varint zero as terminator',
		star_hex: '2A6C010008A1652474797065608000',
	},
	{
		comment: 'non-canonical non-zero-length key prefix',
		star_hex: '2A6C010008A165247479706560018100AA0000',
	},
	{
		comment: 'present key no value',
		star_hex: '2A6C010008A1652474797065600101AA',
	},
	{
		comment: 'truncated value after length prefix',
		star_hex: '2A6C010008A1652474797065600101AA01',
	},
	{
		comment: 'truncated multi-byte value length prefix',
		star_hex: '2A6C010008A165247479706560010080',
	},
	{
		comment: 'truncated mid-value',
		star_hex: '2A6C010008A1652474797065600101AA02BB',
	},
	{
		comment: 'non-canonical zero value length prefix',
		star_hex: '2A6C010008A1652474797065600100800000',
	},
	{
		comment: 'non-canonical non-zero-length value prefix',
		star_hex: '2A6C010008A16524747970656001008100BB00',
	},
	{
		comment: 'invalid control byte after data pair',
		star_hex: '2A6C010008A16524747970656001000002000000',
	},
];

const fromHex = (hex: string): Uint8Array => {
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}

	return out;
};

const toStream = (buf: Uint8Array, size: number): ReadableStream<Uint8Array> => {
	let pos = 0;
	return new ReadableStream({
		pull(controller) {
			if (pos >= buf.length) {
				controller.close();
				return;
			}

			controller.enqueue(buf.slice(pos, (pos += size)));
		},
	});
};

const readStreamed = async (buf: Uint8Array, chunkSize: number) => {
	await using star = fromStream(toStream(buf, chunkSize));
	const meta = await star.meta();
	const pairs = [];
	for await (const { key, value } of star) {
		pairs.push({ key, value });
	}

	return { meta, pairs };
};

describe('STAR interop fixtures', () => {
	describe('valid', () => {
		for (const fixture of VALID_FIXTURES) {
			it(fixture.comment, async () => {
				const bytes = fromHex(fixture.star_hex);
				const expected = {
					meta: fixture.decoded.meta,
					pairs: fixture.decoded.pairs.map(({ key_hex, value_hex }) => ({
						key: fromHex(key_hex),
						value: fromHex(value_hex),
					})),
				};

				const sync = fromUint8Array(bytes);
				expect({
					meta: sync.meta,
					pairs: Array.from(sync, ({ key, value }) => ({ key, value })),
				}).toEqual(expected);

				for (const chunkSize of [1, 3, bytes.length || 1]) {
					expect(await readStreamed(bytes, chunkSize)).toEqual(expected);
				}

				// writer round-trip produces identical bytes
				const chunks: Uint8Array[] = [];
				for await (const chunk of writeStarStream(expected.meta, expected.pairs)) {
					chunks.push(chunk);
				}
				expect(concat(chunks)).toEqual(bytes);
			});
		}
	});

	describe('invalid', () => {
		for (const fixture of INVALID_FIXTURES) {
			it(fixture.comment, async () => {
				const bytes = fromHex(fixture.star_hex);

				expect(() => {
					const star = fromUint8Array(bytes);
					Array.from(star);
				}).toThrow();

				await expect(readStreamed(bytes, 1)).rejects.toThrow();
				await expect(readStreamed(bytes, bytes.length || 1)).rejects.toThrow();
			});
		}
	});
});
