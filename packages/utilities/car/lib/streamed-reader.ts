import * as CBOR from '@atcute/cbor';
import type { Cid, CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import * as varint from '@atcute/varint';

import { type CarEntry, type CarHeader, type CarReaderOptions, isCarV1Header } from './types.ts';
import { verifyBlock } from './verify.ts';

export interface StreamedCarReader {
	header(): Promise<CarHeader>;
	roots(): Promise<CidLink[]>;

	dispose(): Promise<void>;

	[Symbol.asyncDispose](): Promise<void>;
	[Symbol.asyncIterator](): AsyncIterator<CarEntry>;
}

/**
 * creates a transform stream from CAR bytes to block entries
 *
 * @param options reader options
 * @returns a stream pair; read and verification errors propagate to the readable stream
 */
export const carEntryTransform = (options?: CarReaderOptions): ReadableWritablePair<CarEntry, Uint8Array> => {
	const transform = new TransformStream<Uint8Array, Uint8Array>();
	let car: StreamedCarReader | undefined;

	return {
		readable: new ReadableStream({
			async start(controller) {
				car = fromStream(transform.readable, options);

				try {
					for await (const entry of car) {
						controller.enqueue(entry);
					}

					await car.dispose();

					controller.close();
				} catch (err) {
					controller.error(err);

					await car.dispose();
				}
			},
			async cancel() {
				if (car !== undefined) {
					await car.dispose();
				}
			},
		}),
		writable: transform.writable,
	};
};

/**
 * reads a CAR archive from a stream
 *
 * verifies each block against its CID during iteration unless `verifyBlocks` is false.
 *
 * @param stream the CAR archive byte stream
 * @param options reader options
 * @returns a reader for the header and blocks
 * @throws during reads or iteration if the archive is malformed or a block does not match its CID
 *   (`CarBlockMismatchError`)
 */
export const fromStream = (
	stream: ReadableStream<Uint8Array>,
	options?: CarReaderOptions,
): StreamedCarReader => {
	const verifyBlocks = options?.verifyBlocks ?? true;
	const maxBytes = options?.maxBytes;
	const maxBlocks = options?.maxBlocks;

	if (maxBytes !== undefined && !(maxBytes >= 0)) {
		throw new RangeError(`invalid maxBytes limit; got=${maxBytes}`);
	}
	if (maxBlocks !== undefined && !(maxBlocks >= 0)) {
		throw new RangeError(`invalid maxBlocks limit; got=${maxBlocks}`);
	}

	let chunk: Uint8Array = new Uint8Array(0);
	let chunkPos = 0;
	let offset = 0;
	let receivedBytes = 0;

	let _header: CarHeader | undefined;

	const reader = stream.getReader();

	// advances to the next chunk holding an unread byte; returns false once the stream ends.
	// a readable stream may legally emit zero-length chunks, so this must loop past them
	// rather than treat an empty chunk as data
	const refill = async (): Promise<boolean> => {
		while (chunkPos >= chunk.length) {
			const { value, done } = await reader.read();
			if (done) {
				return false;
			}

			receivedBytes += value.byteLength;
			if (maxBytes !== undefined && receivedBytes > maxBytes) {
				throw new RangeError(`car archive exceeds maxBytes limit; limit=${maxBytes}`);
			}

			chunk = value;
			chunkPos = 0;
		}

		return true;
	};

	const readVarint = async (): Promise<number> => {
		// a varint can span chunks, so gather its bytes before decoding
		const bytes = new Uint8Array(8);
		let length = 0;

		while (length < bytes.length) {
			if (chunkPos >= chunk.length && !(await refill())) {
				throw new Error(`unexpected eof while decoding varint`);
			}

			const byte = chunk[chunkPos++]!;
			offset++;

			bytes[length++] = byte;

			if (byte < 0x80) {
				return varint.decode(bytes, 0, length).value;
			}
		}

		throw new RangeError(`varint too long`);
	};

	const readExact = async (n: number): Promise<Uint8Array> => {
		if (maxBytes !== undefined && offset + n > maxBytes) {
			throw new RangeError(`car archive exceeds maxBytes limit; limit=${maxBytes}`);
		}

		// fast path: the bytes are contiguous in the current chunk, so hand back a view into
		// it instead of copying (the sync reader returns views into its source buffer too)
		if (chunkPos + n <= chunk.length) {
			const buffer = chunk.subarray(chunkPos, chunkPos + n);
			chunkPos += n;
			offset += n;
			return buffer;
		}

		// slow path: the read spans chunk boundaries, so assemble it into a fresh buffer
		const buffer = new Uint8Array(n);
		let written = 0;

		while (written < n) {
			if (chunkPos >= chunk.length && !(await refill())) {
				throw new Error('unexpected eof while reading data');
			}

			const taken = Math.min(n - written, chunk.length - chunkPos);
			buffer.set(chunk.subarray(chunkPos, chunkPos + taken), written);

			written += taken;
			chunkPos += taken;
		}

		offset += n;
		return buffer;
	};

	const readCid = async (): Promise<Cid> => {
		const bytes = await readExact(36);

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
			version: version,
			codec: codec,
			digest: {
				codec: digestType,
				contents: bytes.subarray(4, 36),
			},
			bytes: bytes,
		};
	};

	return {
		[Symbol.asyncDispose]() {
			return this.dispose();
		},

		async dispose() {
			await reader.cancel();
		},

		async header(): Promise<CarHeader> {
			if (_header !== undefined) {
				return _header;
			}

			const headerStart = offset;

			const headerSize = await readVarint();
			if (headerSize === 0) {
				throw new RangeError(`invalid car header; length=0`);
			}

			const dataStart = offset;

			const raw = await readExact(headerSize);
			const data = CBOR.decode(raw);
			if (!isCarV1Header(data)) {
				throw new TypeError(`expected a car v1 archive`);
			}

			const dataEnd = offset;
			const headerEnd = offset;

			return (_header = { data, headerStart, headerEnd, dataStart, dataEnd });
		},

		async roots(): Promise<CidLink[]> {
			const header = await this.header();

			return header.data.roots;
		},

		async *[Symbol.asyncIterator](): AsyncGenerator<CarEntry> {
			// ensure the header is read first
			if (_header === undefined) {
				await this.header();
			}

			let blockCount = 0;

			while (true) {
				if (!(await refill())) {
					return;
				}

				if (maxBlocks !== undefined && blockCount >= maxBlocks) {
					throw new RangeError(`car archive exceeds maxBlocks limit; limit=${maxBlocks}`);
				}
				blockCount++;

				const entryStart = offset;
				const entrySize = await readVarint();

				if (entrySize < 36) {
					throw new RangeError(`invalid car block; length=${entrySize}`);
				}

				const cidStart = offset;
				const cid = await readCid();

				const bytesStart = offset;
				const bytesSize = entrySize - 36;
				const bytes = await readExact(bytesSize);

				if (verifyBlocks) {
					verifyBlock(cid, bytes);
				}

				const cidEnd = bytesStart;
				const bytesEnd = offset;
				const entryEnd = bytesEnd;

				yield {
					cid,
					bytes,

					entryStart,
					entryEnd,
					cidStart,
					cidEnd,
					bytesStart,
					bytesEnd,
				};
			}
		},
	};
};
