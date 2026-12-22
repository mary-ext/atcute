import * as CID from '@atcute/cid';
import { toBase16 } from '@atcute/multibase';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { REPO_CAR } from './_test-util/fixtures.ts';
import { fromUint8Array } from './reader.ts';
import type { CarBlock } from './types.ts';
import { writeCar, writeCarStream } from './writer.ts';

const createBlock = (contents: string): CarBlock => {
	const data = encodeUtf8(contents);
	return { cid: CID.createSync(CID.CODEC_RAW, data).bytes, data };
};

const collect = async (...args: Parameters<typeof writeCarStream>): Promise<Uint8Array> => {
	return concat(await Array.fromAsync(writeCarStream(...args)));
};

describe.each([
	['writeCar', async (...args: Parameters<typeof writeCar>) => writeCar(...args)],
	['writeCarStream', collect],
])('%s', (_name, write) => {
	it('reproduces an archive byte for byte', async () => {
		const reader = fromUint8Array(REPO_CAR);
		const blocks = Array.from(reader, (entry) => ({ cid: entry.cid.bytes, data: entry.bytes }));

		expect(await write(reader.roots, blocks)).toEqual(REPO_CAR);
	});

	it('writes archives without roots or blocks', async () => {
		// {"roots": [], "version": 1}
		expect(toBase16(await write([], []))).toBe('11a265726f6f7473806776657273696f6e01');
	});

	it('writes blocks whose length needs a longer varint', async () => {
		for (const length of [0, 91, 92, 16_347, 16_348]) {
			const block = createBlock('a'.repeat(length));
			const car = await write([], [block]);

			expect(Array.from(fromUint8Array(car), (entry) => entry.bytes)).toEqual([block.data]);
		}
	});
});

describe('writeCarStream', () => {
	it('accepts async iterables and yields a chunk for the header and each block', async () => {
		const blocks = ['one', 'two', 'three'].map(createBlock);
		const generate = async function* () {
			yield* blocks;
		};

		const chunks = await Array.fromAsync(writeCarStream([], generate()));

		expect(chunks).toHaveLength(4);
		expect(concat(chunks)).toEqual(writeCar([], blocks));
	});
});
