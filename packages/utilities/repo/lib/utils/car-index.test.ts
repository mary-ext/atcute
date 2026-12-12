import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { BlockMismatchError } from '../errors.ts';

import { CarBlockIndex, CarBlockSet } from './car-index.ts';

describe('CarBlockIndex', () => {
	it('indexes CAR entries, reconstructs exact CarEntry offsets, and grows past threshold', () => {
		const blocks: { cid: Uint8Array; data: Uint8Array }[] = [];
		for (let i = 0; i < 80; i++) {
			const data = CBOR.encode({ index: i, payload: 'x'.repeat((i % 5) * 40) });
			const cid = CID.createSync(CID.CODEC_DCBOR, data).bytes;
			blocks.push({ cid, data });
		}

		const root = new CID.CidLinkWrapper(blocks[0]!.cid);
		const carBytes = CAR.writeCar([root], blocks);

		const index = new CarBlockIndex(carBytes, 0);
		const expected = new Map<string, CAR.CarEntry>();

		for (const entry of CAR.fromUint8Array(carBytes)) {
			index.add(entry.entryStart, entry.cidStart, entry.bytesEnd);
			expected.set(CID.toString(entry.cid), entry);
		}

		expect(index.size).toBe(80);
		expect([...index.rawEntries()]).toHaveLength(80);
		expect([...index.rawCids()]).toHaveLength(80);

		for (const [cidStr, orig] of expected) {
			expect(index.has(orig.cid.bytes)).toBe(true);
			expect(index.getBytes(orig.cid.bytes)).toEqual(orig.bytes);

			const reconstructed = index.entryAt(index.findSlot(orig.cid.bytes));
			expect(reconstructed.entryStart).toBe(orig.entryStart);
			expect(reconstructed.entryEnd).toBe(orig.entryEnd);
			expect(reconstructed.cidStart).toBe(orig.cidStart);
			expect(reconstructed.cidEnd).toBe(orig.cidEnd);
			expect(reconstructed.bytesStart).toBe(orig.bytesStart);
			expect(reconstructed.bytesEnd).toBe(orig.bytesEnd);
			expect(reconstructed.bytes).toEqual(orig.bytes);
			expect(CID.toString(reconstructed.cid)).toBe(cidStr);
		}

		const absent = CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ absent: true })).bytes;
		expect(index.has(absent)).toBe(false);
		expect(index.getBytes(absent)).toBeNull();
		expect(index.findSlot(absent)).toBe(-1);
	});

	it('drops blocks that are not retained', () => {
		const blocks = Array.from({ length: 200 }, (_, n) => {
			const data = CBOR.encode({ n });
			return { cid: CID.createSync(CID.CODEC_DCBOR, data).bytes, data };
		});
		const { index } = CarBlockIndex.fromCar(CAR.writeCar([new CID.CidLinkWrapper(blocks[0]!.cid)], blocks));

		const keep = new CarBlockSet(index);
		for (let i = 0; i < blocks.length; i += 3) {
			expect(keep.add(index.findSlot(blocks[i]!.cid))).toBe(true);
			expect(keep.add(index.findSlot(blocks[i]!.cid))).toBe(false);
		}
		expect(keep.size).toBe(67);

		index.retain(keep);
		expect(index.size).toBe(67);
		expect([...index.rawCids()]).toHaveLength(67);
		for (let i = 0; i < blocks.length; i++) {
			const { cid, data } = blocks[i]!;
			expect(index.getBytes(cid)).toEqual(i % 3 === 0 ? data : null);
		}
	});

	it('overwrites duplicate CIDs with last-write-wins without changing size', () => {
		const data = CBOR.encode({ dup: true });
		const cid = CID.createSync(CID.CODEC_DCBOR, data).bytes;
		const root = new CID.CidLinkWrapper(cid);
		const carBytes = CAR.writeCar(
			[root],
			[
				{ cid, data },
				{ cid, data },
			],
		);

		const index = new CarBlockIndex(carBytes);
		let lastEntry: CAR.CarEntry | undefined;
		for (const entry of CAR.fromUint8Array(carBytes)) {
			index.add(entry.entryStart, entry.cidStart, entry.bytesEnd);
			lastEntry = entry;
		}

		expect(index.size).toBe(1);
		expect(index.entryAt(index.findSlot(cid)).cidStart).toBe(lastEntry!.cidStart);
	});

	it('rejects non-36-byte CID buffers on lookup', () => {
		const index = new CarBlockIndex(new Uint8Array(64));
		expect(() => index.has(new Uint8Array(35))).toThrow(RangeError);
		expect(() => index.getBytes(new Uint8Array(37))).toThrow(RangeError);
		expect(() => index.findSlot(new Uint8Array(0))).toThrow(RangeError);
	});

	it('scans and verifies CAR v1 framing directly in CarBlockIndex.fromCar', () => {
		const smallData = CBOR.encode({ s: 1 });
		const largeData = CBOR.encode({ payload: 'a'.repeat(300) }); // forces 2-byte section length varint
		const rawData = new Uint8Array([1, 2, 3, 4]);
		const smallCid = CID.createSync(CID.CODEC_DCBOR, smallData).bytes;
		const largeCid = CID.createSync(CID.CODEC_DCBOR, largeData).bytes;
		const rawCid = CID.createSync(CID.CODEC_RAW, rawData).bytes;

		const root = new CID.CidLinkWrapper(smallCid);
		const carBytes = CAR.writeCar(
			[root],
			[
				{ cid: smallCid, data: smallData },
				{ cid: largeCid, data: largeData },
				{ cid: rawCid, data: rawData },
			],
		);

		const { roots, index, blockCount } = CarBlockIndex.fromCar(carBytes, { verifyBlocks: true });
		expect(roots).toHaveLength(1);
		expect(blockCount).toBe(3);
		expect(index.size).toBe(3);
		expect(index.getBytes(smallCid)).toEqual(smallData);
		expect(index.getBytes(largeCid)).toEqual(largeData);
		expect(index.getBytes(rawCid)).toEqual(rawData);

		// tampering with a block payload throws BlockMismatchError when verifyBlocks is true
		const tampered = carBytes.slice();
		tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
		expect(() => CarBlockIndex.fromCar(tampered, { verifyBlocks: true })).toThrow(BlockMismatchError);
		expect(CarBlockIndex.fromCar(tampered, { verifyBlocks: false }).index.size).toBe(3);
	});

	it('rejects malformed CAR v1 block framing identically to @atcute/car', () => {
		const data = CBOR.encode({ ok: true });
		const cid = CID.createSync(CID.CODEC_DCBOR, data).bytes;
		const root = new CID.CidLinkWrapper(cid);
		const emptyCar = CAR.writeCar([root], []);

		const append = (extra: number[]): Uint8Array => {
			const out = new Uint8Array(emptyCar.length + extra.length);
			out.set(emptyCar);
			out.set(extra, emptyCar.length);
			return out;
		};

		// non-minimal varint
		expect(() => CarBlockIndex.fromCar(append([0x80, 0x00]), { verifyBlocks: false })).toThrow(RangeError);
		// truncated varint
		expect(() => CarBlockIndex.fromCar(append([0x80]), { verifyBlocks: false })).toThrow(RangeError);
		// varint > 8 bytes
		expect(() =>
			CarBlockIndex.fromCar(append([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), {
				verifyBlocks: false,
			}),
		).toThrow(RangeError);
		// varint > MAX_SAFE_INTEGER
		expect(() =>
			CarBlockIndex.fromCar(append([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10]), {
				verifyBlocks: false,
			}),
		).toThrow(RangeError);
		// entryLength < 36
		expect(() => CarBlockIndex.fromCar(append([10, 0, 0]), { verifyBlocks: false })).toThrow(RangeError);
		// truncated CID
		expect(() => CarBlockIndex.fromCar(append([36, 0x01, 0x71]), { verifyBlocks: false })).toThrow(
			RangeError,
		);

		// invalid CID header fields (version, codec, digest type, digest size)
		for (const [offset, bad] of [
			[0, 0x00],
			[1, 0x99],
			[2, 0x13],
			[3, 31],
		] as const) {
			const badCid = cid.slice();
			badCid[offset] = bad;
			expect(() =>
				CarBlockIndex.fromCar(append([36 + data.length, ...badCid, ...data]), { verifyBlocks: false }),
			).toThrow(RangeError);
		}

		// truncated payload
		expect(() =>
			CarBlockIndex.fromCar(append([36 + data.length + 5, ...cid, ...data]), { verifyBlocks: false }),
		).toThrow(RangeError);
	});
});
