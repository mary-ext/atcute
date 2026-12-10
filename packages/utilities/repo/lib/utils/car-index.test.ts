import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';

import { describe, expect, it } from 'vitest';

import { CarBlockIndex } from './car-index.ts';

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

			const reconstructed = index.getCarEntry(orig.cid.bytes);
			expect(reconstructed).toBeDefined();
			expect(reconstructed!.entryStart).toBe(orig.entryStart);
			expect(reconstructed!.entryEnd).toBe(orig.entryEnd);
			expect(reconstructed!.cidStart).toBe(orig.cidStart);
			expect(reconstructed!.cidEnd).toBe(orig.cidEnd);
			expect(reconstructed!.bytesStart).toBe(orig.bytesStart);
			expect(reconstructed!.bytesEnd).toBe(orig.bytesEnd);
			expect(reconstructed!.bytes).toEqual(orig.bytes);
			expect(CID.toString(reconstructed!.cid)).toBe(cidStr);
		}

		const absent = CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ absent: true })).bytes;
		expect(index.has(absent)).toBe(false);
		expect(index.getBytes(absent)).toBeNull();
		expect(index.getCarEntry(absent)).toBeUndefined();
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
		expect(index.getCarEntry(cid)!.cidStart).toBe(lastEntry!.cidStart);
	});

	it('rejects non-36-byte CID buffers on lookup', () => {
		const index = new CarBlockIndex(new Uint8Array(64));
		expect(() => index.has(new Uint8Array(35))).toThrow(RangeError);
		expect(() => index.getBytes(new Uint8Array(37))).toThrow(RangeError);
		expect(() => index.getCarEntry(new Uint8Array(0))).toThrow(RangeError);
	});
});
