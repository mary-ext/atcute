import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { concat, encodeUtf8, toSha256Sync } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { REPO_CAR } from './_test-util/fixtures.ts';
import { CarBlockMismatchError } from './errors.ts';
import { fromUint8Array } from './reader.ts';
import { carEntryTransform, fromStream } from './streamed-reader.ts';
import type { CarEntry, CarHeader, CarReaderOptions } from './types.ts';
import { serializeCarEntry, serializeCarHeader } from './writer.ts';

const streamOf = (chunks: Uint8Array[]): ReadableStream<Uint8Array> => {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}

			controller.close();
		},
	});
};

const singleBytes = (bytes: Uint8Array): Uint8Array[] => Array.from(bytes, (byte) => Uint8Array.of(byte));

type Read = (
	car: Uint8Array,
	options?: CarReaderOptions,
) => Promise<{ header: CarHeader; entries: CarEntry[] }>;

const readStream = async (chunks: Uint8Array[], options?: CarReaderOptions) => {
	await using reader = fromStream(streamOf(chunks), options);

	return { header: await reader.header(), entries: await Array.fromAsync(reader) };
};

const READERS: [name: string, read: Read][] = [
	[
		'fromUint8Array',
		async (car, options) => {
			const reader = fromUint8Array(car, options);
			return { header: reader.header, entries: Array.from(reader) };
		},
	],
	['fromStream', (car, options) => readStream([car], options)],
	// every read spans a chunk boundary, which takes the copying path
	['fromStream, one byte at a time', (car, options) => readStream(singleBytes(car), options)],
];

const HEADER = serializeCarHeader([CID.toCidLink(CID.fromDigest(CID.CODEC_DCBOR, new Uint8Array(32)))]);
const HELLO = encodeUtf8('hello');
const HELLO_CID = CID.fromDigest(CID.CODEC_RAW, toSha256Sync(HELLO));
const HELLO_ENTRY = serializeCarEntry(HELLO_CID.bytes, HELLO);

const frame = (contents: Uint8Array): Uint8Array => concat([Uint8Array.of(contents.length), contents]);

const cidWith = (index: number, value: number): Uint8Array => {
	const bytes = HELLO_CID.bytes.slice();
	bytes[index] = value;
	return bytes;
};

describe.each(READERS)('%s', (_name, read) => {
	it('reads an archive', async () => {
		const { header, entries } = await read(REPO_CAR);

		expect(header).toEqual({
			data: {
				version: 1,
				roots: [CID.toCidLink(CID.fromString('bafyreieqh4enamx6dlbhoofeiss76zhppsdyf24scggmjclty246ucmdye'))],
			},
			headerStart: 0,
			dataStart: 1,
			dataEnd: 59,
			headerEnd: 59,
		});

		expect(
			entries.map((entry) => [
				CID.toString(entry.cid),
				entry.entryStart,
				entry.cidStart,
				entry.bytesStart,
				entry.entryEnd,
			]),
		).toEqual([
			['bafyreihkdpfd6d36zlpbsxmfatgenl37kl6j73l7l27h6xqh2zoyffrk5i', 59, 61, 97, 204],
			['bafyreieqh4enamx6dlbhoofeiss76zhppsdyf24scggmjclty246ucmdye', 204, 206, 242, 430],
			['bafyreidwrg4std327by5jwud3p3iveq66h6hfdkbj2acrwlo2ytx4hej3a', 430, 432, 468, 596],
			['bafyreidpjcjfe2c76d67phxzjguc2xzycq6bsrbo5gsjl6htqmqildjlgm', 596, 598, 634, 727],
			['bafyreihd7ict3u3s64lxak2yfa7gtzazmbeizxukbddkdw2w63id3g6enq', 727, 729, 765, 1018],
		]);

		for (const entry of entries) {
			expect(entry.bytes).toEqual(REPO_CAR.subarray(entry.bytesStart, entry.bytesEnd));
			expect(entry.cid.bytes).toEqual(REPO_CAR.subarray(entry.cidStart, entry.cidEnd));
			expect(entry.cidEnd).toBe(entry.bytesStart);
			expect(entry.bytesEnd).toBe(entry.entryEnd);
		}
	});

	it('reads an archive without blocks', async () => {
		expect((await read(HEADER)).entries).toEqual([]);
	});

	it.each<[name: string, car: Uint8Array, error: RegExp]>([
		['an empty archive', new Uint8Array(0), /unexpected e(of|nd)/],
		['an empty header', Uint8Array.of(0), /invalid car header/],
		['a truncated header', HEADER.subarray(0, -1), /unexpected e(of|nd)/],
		['another car version', frame(CBOR.encode({ version: 2, roots: [] })), /expected a car v1 archive/],
		['a header without roots', frame(CBOR.encode({ version: 1 })), /expected a car v1 archive/],
		['an overlong varint', new Uint8Array(10).fill(0xff), /varint too long/],
		['a non-minimal varint', concat([HEADER, Uint8Array.of(0x80, 0x00)]), /non-minimal varint/],
		[
			'a varint above the safe integer range',
			concat([HEADER, Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10)]),
			/exceeds maximum safe integer/,
		],
		['a truncated varint', concat([HEADER, Uint8Array.of(0x80)]), /unexpected e(of|nd)/],
		// has enough bytes after it for a CID, which would read past the end of the block
		[
			'a block too short for its CID',
			concat([HEADER, Uint8Array.of(35), new Uint8Array(40)]),
			/invalid car block/,
		],
		['a truncated CID', concat([HEADER, HELLO_ENTRY.subarray(0, 20)]), /unexpected e(of|nd)/],
		['truncated block data', concat([HEADER, HELLO_ENTRY.subarray(0, -1)]), /unexpected e(of|nd)/],
		['a CIDv0', concat([HEADER, frame(cidWith(0, 0))]), /incorrect cid version/],
		['an unsupported codec', concat([HEADER, frame(cidWith(1, 0x70))]), /incorrect cid codec/],
		['an unsupported hash', concat([HEADER, frame(cidWith(2, 0x13))]), /incorrect cid digest type/],
		['a truncated digest', concat([HEADER, frame(cidWith(3, 20))]), /incorrect cid digest size/],
	])('rejects %s', async (_case, car, error) => {
		await expect(read(car)).rejects.toThrow(error);
	});

	it('rejects blocks that do not match their CID, unless told not to verify', async () => {
		const forged = CID.fromDigest(CID.CODEC_DCBOR, new Uint8Array(32).fill(7));
		const car = concat([HEADER, HELLO_ENTRY, serializeCarEntry(forged.bytes, HELLO)]);

		const error = await read(car).catch((err: unknown) => err);
		expect(error).toBeInstanceOf(CarBlockMismatchError);
		expect(error).toMatchObject({
			cid: CID.toString(forged),
			actual: CID.toString(CID.fromDigest(CID.CODEC_DCBOR, toSha256Sync(HELLO))),
		});

		expect((await read(car, { verifyBlocks: false })).entries).toHaveLength(2);
	});

	it('enforces maxBytes and maxBlocks', async () => {
		const { byteLength } = REPO_CAR;

		expect((await read(REPO_CAR, { maxBytes: byteLength, maxBlocks: 5 })).entries).toHaveLength(5);

		await expect(read(REPO_CAR, { maxBytes: byteLength - 1 })).rejects.toThrow(/exceeds maxBytes/);
		await expect(read(REPO_CAR, { maxBlocks: 4 })).rejects.toThrow(/exceeds maxBlocks/);

		await expect(read(REPO_CAR, { maxBytes: -1 })).rejects.toThrow(/invalid maxBytes/);
		await expect(read(REPO_CAR, { maxBlocks: Number.NaN })).rejects.toThrow(/invalid maxBlocks/);
	});
});

describe('fromUint8Array', () => {
	it('replays entries on each iteration', () => {
		const reader = fromUint8Array(REPO_CAR);

		expect(Array.from(reader)).toHaveLength(5);
		expect(Array.from(reader)).toHaveLength(5);
	});

	it('yields the blocks before a mismatched one', () => {
		const altered = HELLO_ENTRY.slice();
		altered[altered.length - 1]! ^= 1;

		const iterator = fromUint8Array(concat([HEADER, HELLO_ENTRY, altered]))[Symbol.iterator]();

		expect(iterator.next()).toMatchObject({ done: false, value: { bytes: HELLO } });
		expect(() => iterator.next()).toThrow(CarBlockMismatchError);
	});
});

describe('fromStream', () => {
	it('skips empty chunks', async () => {
		const empty = new Uint8Array(0);
		const { entries } = await readStream([empty, HEADER, empty, HELLO_ENTRY, empty]);

		expect(entries).toHaveLength(1);
	});

	it('rejects an oversized header before allocating for it', async () => {
		// claims a header of about 2 GiB
		const car = Uint8Array.of(0x80, 0x80, 0x80, 0x80, 0x08);

		await expect(readStream([car], { maxBytes: 1024 })).rejects.toThrow(/exceeds maxBytes/);
	});
});

describe('carEntryTransform', () => {
	it('yields the same entries as fromUint8Array', async () => {
		const stream = streamOf([REPO_CAR]).pipeThrough(carEntryTransform());

		expect(await Array.fromAsync(stream)).toEqual(Array.from(fromUint8Array(REPO_CAR)));
	});

	it('cancels the source stream on errors', async () => {
		let cancelled = false;
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Uint8Array.of(0));
			},
			cancel() {
				cancelled = true;
			},
		});

		await expect(Array.fromAsync(source.pipeThrough(carEntryTransform()))).rejects.toThrow(
			/invalid car header/,
		);
		expect(cancelled).toBe(true);
	});
});
