import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import { allocUnsafe } from '@atcute/uint8array';
import * as varint from '@atcute/varint';

import type { CarBlock } from './types.ts';

/**
 * serializes a CAR v1 header
 *
 * @param roots array of root CIDs (typically just one)
 * @returns the serialized header bytes
 * @internal
 */
export const serializeCarHeader = (roots: readonly CidLink[]): Uint8Array<ArrayBuffer> => {
	const headerData = CBOR.encode({
		version: 1,
		roots: roots,
	});

	const prefixSize = varint.encodingLength(headerData.length);
	const result = allocUnsafe(prefixSize + headerData.length);

	varint.encode(headerData.length, result, 0);
	result.set(headerData, prefixSize);

	return result;
};

/**
 * serializes a single CAR entry (block)
 *
 * @param cid the CID of the block (as bytes)
 * @param data the block data
 * @returns the serialized entry bytes
 * @internal
 */
export const serializeCarEntry = (cid: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> => {
	const entrySize = cid.length + data.length;
	const prefixSize = varint.encodingLength(entrySize);
	const result = allocUnsafe(prefixSize + entrySize);

	varint.encode(entrySize, result, 0);
	result.set(cid, prefixSize);
	result.set(data, prefixSize + cid.length);

	return result;
};

/**
 * synchronously serializes a CAR v1 archive into a single buffer
 *
 * @param roots root CIDs for the CAR file
 * @param blocks iterable of blocks to write
 * @returns serialized CAR v1 bytes
 */
export const writeCar = (roots: readonly CidLink[], blocks: Iterable<CarBlock>): Uint8Array<ArrayBuffer> => {
	const headerData = CBOR.encode({
		version: 1,
		roots: roots,
	});
	const headerPrefixSize = varint.encodingLength(headerData.length);

	const items: CarBlock[] = [];
	let totalSize = headerPrefixSize + headerData.length;

	for (const block of blocks) {
		const entrySize = block.cid.length + block.data.length;
		totalSize += varint.encodingLength(entrySize) + entrySize;
		items.push(block);
	}

	const result = allocUnsafe(totalSize);
	let offset = 0;

	varint.encode(headerData.length, result, offset);
	offset += headerPrefixSize;
	result.set(headerData, offset);
	offset += headerData.length;

	for (let i = 0, len = items.length; i < len; i++) {
		const block = items[i]!;
		const entrySize = block.cid.length + block.data.length;
		const prefixSize = varint.encodingLength(entrySize);

		varint.encode(entrySize, result, offset);
		offset += prefixSize;
		result.set(block.cid, offset);
		offset += block.cid.length;
		result.set(block.data, offset);
		offset += block.data.length;
	}

	return result;
};

/**
 * creates an async generator that yields CAR file chunks
 *
 * @example
 * 	const blocks = async function* () {
 * 		yield { cid: commitCid.bytes, data: commitBytes };
 * 		yield { cid: nodeCid.bytes, data: nodeBytes };
 * 	};
 *
 * 	// Stream chunks
 * 	for await (const chunk of writeCarStream([rootCid], blocks())) {
 * 		stream.write(chunk);
 * 	}
 *
 * 	// Or collect into array (requires Array.fromAsync or polyfill)
 * 	const chunks = await Array.fromAsync(writeCarStream([rootCid], blocks()));
 *
 * @param roots root CIDs for the CAR file
 * @param blocks async iterable of blocks to write
 * @yields Uint8Array chunks of the CAR file (header, then entries)
 */
export async function* writeCarStream(
	roots: readonly CidLink[],
	blocks: AsyncIterable<CarBlock> | Iterable<CarBlock>,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	// Emit header first
	yield serializeCarHeader(roots);

	// Then emit each block entry
	for await (const block of blocks) {
		yield serializeCarEntry(block.cid, block.data);
	}
}
