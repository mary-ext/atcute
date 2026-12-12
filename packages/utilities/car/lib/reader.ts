import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import * as varint from '@atcute/varint';

import { type CarEntry, type CarHeader, type CarReaderOptions, isCarV1Header } from './types.ts';
import { verifyBlock } from './verify.ts';

export interface SyncCarReader {
	readonly header: CarHeader;
	readonly roots: CidLink[];

	[Symbol.iterator](): IterableIterator<CarEntry>;
}

/**
 * reads a CAR archive from a buffer
 *
 * verifies each block against its CID during iteration unless `verifyBlocks` is false.
 *
 * @param buffer the CAR archive bytes
 * @param options reader options
 * @returns the archive header and an iterable of blocks
 * @throws if the header is malformed
 * @throws during iteration if a block is malformed or does not match its CID (`CarBlockMismatchError`)
 */
export const fromUint8Array = (buffer: Uint8Array, options?: CarReaderOptions): SyncCarReader => {
	const verifyBlocks = options?.verifyBlocks ?? true;
	const maxBytes = options?.maxBytes;
	const maxBlocks = options?.maxBlocks;

	if (maxBytes !== undefined) {
		if (!(maxBytes >= 0)) {
			throw new RangeError(`invalid maxBytes limit; got=${maxBytes}`);
		}
		if (buffer.byteLength > maxBytes) {
			throw new RangeError(`car archive exceeds maxBytes limit; limit=${maxBytes}; got=${buffer.byteLength}`);
		}
	}

	if (maxBlocks !== undefined && !(maxBlocks >= 0)) {
		throw new RangeError(`invalid maxBlocks limit; got=${maxBlocks}`);
	}

	const { header, nextOffset: headerOffset } = readHeader(buffer, 0);

	return {
		header,
		roots: header.data.roots,

		[Symbol.iterator](): IterableIterator<CarEntry> {
			let pos = headerOffset;
			let blockCount = 0;

			return {
				next(): IteratorResult<CarEntry> {
					if (pos >= buffer.length) {
						return {
							done: true,
							value: undefined,
						};
					}

					if (maxBlocks !== undefined && blockCount >= maxBlocks) {
						throw new RangeError(`car archive exceeds maxBlocks limit; limit=${maxBlocks}`);
					}
					blockCount++;

					const entryStart = pos;
					const { value: entryLength, nextOffset: lengthOffset } = varint.decode(buffer, pos, 8);
					pos = lengthOffset;

					if (entryLength < 36) {
						throw new RangeError(`invalid car block; length=${entryLength}`);
					}

					const cidStart = pos;
					const { cid, nextOffset: cidOffset } = readCid(buffer, pos);
					pos = cidOffset;

					const bytesStart = pos;
					const bytesSize = entryLength - 36;
					if (bytesStart + bytesSize > buffer.length) {
						throw new RangeError('unexpected end of data');
					}

					const bytesEnd = bytesStart + bytesSize;
					const bytes = buffer.subarray(bytesStart, bytesEnd);
					pos = bytesEnd;

					if (verifyBlocks) {
						verifyBlock(cid, bytes);
					}

					const cidEnd = bytesStart;
					const entryEnd = bytesEnd;

					return {
						done: false,
						value: {
							cid,
							bytes,

							entryStart,
							entryEnd,
							cidStart,
							cidEnd,
							bytesStart,
							bytesEnd,
						},
					};
				},

				[Symbol.iterator]() {
					return this;
				},
			};
		},
	};
};

const readHeader = (source: Uint8Array, offset: number): { header: CarHeader; nextOffset: number } => {
	const headerStart = offset;
	const { value: length, nextOffset: lengthOffset } = varint.decode(source, offset, 8);
	if (length === 0) {
		throw new RangeError(`invalid car header; length=0`);
	}

	const dataStart = lengthOffset;
	const dataEnd = dataStart + length;
	if (dataEnd > source.length) {
		throw new RangeError('unexpected end of data');
	}

	const data = CBOR.decode(source.subarray(dataStart, dataEnd));
	if (!isCarV1Header(data)) {
		throw new TypeError(`expected a car v1 archive`);
	}

	const headerEnd = dataEnd;

	return {
		header: { data, headerStart, headerEnd, dataStart, dataEnd },
		nextOffset: dataEnd,
	};
};

const readCid = (source: Uint8Array, offset: number): { cid: CID.Cid; nextOffset: number } => {
	const cidEnd = offset + 36;
	if (cidEnd > source.length) {
		throw new RangeError('unexpected end of data');
	}

	const bytes = source.subarray(offset, cidEnd);

	const version = bytes[0]!;
	const codec = bytes[1]!;
	const digestType = bytes[2]!;
	const digestSize = bytes[3]!;

	if (version !== CID.CID_VERSION) {
		throw new RangeError(`incorrect cid version (got v${version})`);
	}

	if (codec !== CID.CODEC_DCBOR && codec !== CID.CODEC_RAW) {
		throw new RangeError(`incorrect cid codec (got 0x${codec.toString(16)})`);
	}

	if (digestType !== CID.HASH_SHA256) {
		throw new RangeError(`incorrect cid digest type (got 0x${digestType.toString(16)})`);
	}

	if (digestSize !== 32) {
		throw new RangeError(`incorrect cid digest size (got ${digestSize})`);
	}

	return {
		cid: {
			version: version,
			codec: codec,
			digest: {
				codec: digestType,
				contents: bytes.subarray(4, 36),
			},
			bytes: bytes,
		},
		nextOffset: cidEnd,
	};
};
