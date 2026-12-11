import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { InvalidMstKeyError, InvalidMstNodeError } from '../errors.ts';

import { EMPTY_NODE_CID, MSTNode } from './node.ts';
import type { TreeEntry } from './types.ts';

const VALUE_CID = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ $type: 'com.example.test' })));

// two keys of equal height (height 0), sharing a 24-byte prefix
const KEY_A = 'app.bsky.feed.post/3ka000';
const KEY_B = 'app.bsky.feed.post/3ka001';
const SHARED_PREFIX_LENGTH = 24;

const entry = (p: number, suffix: string): TreeEntry => {
	return { k: CBOR.toBytes(encodeUtf8(suffix)), p, t: null, v: VALUE_CID };
};

const serializeEntries = (entries: TreeEntry[]): Uint8Array => {
	return CBOR.encode({ e: entries, l: null });
};

const rawCborMap = (pairs: [string, Uint8Array][]): Uint8Array => {
	return concat([new Uint8Array([0xa0 | pairs.length]), ...pairs.flatMap(([k, v]) => [CBOR.encode(k), v])]);
};

describe('MSTNode', () => {
	it('computes the canonical empty node CID synchronously', () => {
		const empty = MSTNode.empty();

		expect(empty.isEmpty).toBe(true);
		expect(empty.height).toBe(0);
		expect(empty.requireHeight()).toBe(0);
		expect(empty.cid.$link).toBe('bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm');
		expect(EMPTY_NODE_CID.$link).toBe(empty.cid.$link);
	});

	it('creates validated nodes without aliasing caller arrays', () => {
		const keys = [KEY_A, KEY_B];
		const values = [VALUE_CID, VALUE_CID];
		const subtrees = [null, null, null];

		const node = MSTNode.create(keys, values, subtrees);
		keys.push('app.bsky.feed.post/3ka002');

		expect(node.keys).toEqual([KEY_A, KEY_B]);
		expect(node.lowerBound('app.bsky.feed.post/3ka000')).toBe(0);
		expect(node.lowerBound('app.bsky.feed.post/3ka001')).toBe(1);
		expect(node.lowerBound('app.bsky.feed.post/3ka002')).toBe(2);
		expect(node.lowerBound('app.bsky.actor.profile/self')).toBe(0);
	});

	it('binary-searches lowerBound for nodes with more than 8 keys', () => {
		const keys = Array.from({ length: 16 }, (_, i) => `app.bsky.feed.post/k${String(i).padStart(2, '0')}`);
		const values = keys.map(() => VALUE_CID);
		const subtrees = Array.from({ length: keys.length + 1 }, () => null);
		const node = MSTNode._trusted(keys, values, subtrees, 0);

		expect(node.lowerBound('app.bsky.feed.post/a')).toBe(0);
		for (let i = 0; i < keys.length; i++) {
			expect(node.lowerBound(keys[i]!)).toBe(i);
			expect(node.lowerBound(`${keys[i]!}0`)).toBe(i + 1);
		}
		expect(node.lowerBound('app.bsky.feed.post/z')).toBe(keys.length);
	});

	it('rejects malformed arguments in MSTNode.create', () => {
		expect(() => MSTNode.create([KEY_A], [VALUE_CID], [null])).toThrow(InvalidMstNodeError);
		expect(() => MSTNode.create([KEY_A, KEY_B], [VALUE_CID], [null, null, null])).toThrow(
			InvalidMstNodeError,
		);
		expect(() => MSTNode.create([KEY_B, KEY_A], [VALUE_CID, VALUE_CID], [null, null, null])).toThrow(
			InvalidMstNodeError,
		);
		expect(() => MSTNode.create(['badkey'], [VALUE_CID], [null, null])).toThrow(InvalidMstKeyError);

		// mixed heights: 'com.example.record/3jqfcqzm3fo2j' (height 0) vs 'com.example.record/3jqfcqzm3fx2j' (height 2)
		expect(() =>
			MSTNode.create(
				['com.example.record/3jqfcqzm3fo2j', 'com.example.record/3jqfcqzm3fx2j'],
				[VALUE_CID, VALUE_CID],
				[null, null, null],
			),
		).toThrow(InvalidMstNodeError);
	});

	it('returns null height and throws from requireHeight on keyless intermediate nodes', () => {
		const intermediate = MSTNode.create([], [], [VALUE_CID]);

		expect(intermediate.isEmpty).toBe(false);
		expect(intermediate.height).toBeNull();
		expect(() => intermediate.requireHeight()).toThrow(InvalidMstNodeError);
	});
});

describe('MSTNode.deserialize', () => {
	it('accepts a canonically prefix-compressed node and round-trips identically', () => {
		const bytes = serializeEntries([
			entry(0, KEY_A),
			entry(SHARED_PREFIX_LENGTH, KEY_B.slice(SHARED_PREFIX_LENGTH)),
		]);

		const node = MSTNode.deserialize(bytes);

		expect(node.keys).toEqual([KEY_A, KEY_B]);
		expect(node.bytes).toEqual(bytes);
	});

	it('rejects a negative key prefix length', () => {
		const bytes = serializeEntries([entry(0, KEY_A), entry(-2, KEY_B.slice(KEY_A.length - 2))]);

		expect(() => MSTNode.deserialize(bytes)).toThrow(InvalidMstNodeError);
	});

	it('rejects a fractional key prefix length', () => {
		const bytes = serializeEntries([entry(0, KEY_A), entry(1.5, KEY_B.slice(1))]);

		expect(() => MSTNode.deserialize(bytes)).toThrow(InvalidMstNodeError);
	});

	it('rejects a key prefix length past the previous key', () => {
		const bytes = serializeEntries([entry(0, KEY_A), entry(KEY_A.length + 1, 'zzz')]);

		expect(() => MSTNode.deserialize(bytes)).toThrow(InvalidMstNodeError);
	});

	it('rejects non-NodeData CBOR payloads', () => {
		expect(() => MSTNode.deserialize(CBOR.encode({ hello: 'world' }))).toThrow(InvalidMstNodeError);
	});

	it('decodes long keys (>= 56 bytes) and detaches CID bytes from view-slicing Uint8Array subclasses', () => {
		const longA = 'com.example.very.long.collection.name.for.testing/000000000001';
		const longB = 'com.example.very.long.collection.name.for.testing/000000000002';
		const node = MSTNode.create([longA, longB], [VALUE_CID, VALUE_CID], [null, null, null]);

		// simulate Node Buffer.prototype.slice returning a subarray view into a shared backing buffer
		class ViewSliceUint8Array extends Uint8Array {
			override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
				return this.subarray(start, end);
			}
		}

		const wrapped = new ViewSliceUint8Array(node.bytes);
		const decoded = MSTNode.deserialize(wrapped);

		expect(decoded.keys).toEqual([longA, longB]);
		expect(decoded.values[0]!.$link).toBe(VALUE_CID.$link);
		const rawCid = CID.toLinkBytes(decoded.values[0]!);
		expect(rawCid.buffer).not.toBe(wrapped.buffer);
		expect(rawCid.byteLength).toBe(36);
	});

	it('rejects plain CBOR maps masquerading as $link or $bytes in MST nodes', () => {
		const fakeLink = rawCborMap([['$link', CBOR.encode(VALUE_CID.$link)]]);
		const fakeBytes = rawCborMap([['$bytes', CBOR.encode('AAAA')]]);

		// fake link in `l`
		const badLeft = rawCborMap([
			['e', CBOR.encode([])],
			['l', fakeLink],
		]);
		expect(() => MSTNode.deserialize(badLeft)).toThrow(InvalidMstNodeError);

		// fake link in `e[0].v`
		const badValue = rawCborMap([
			[
				'e',
				concat([
					new Uint8Array([0x81]),
					rawCborMap([
						['k', CBOR.encode(CBOR.toBytes(encodeUtf8(KEY_A)))],
						['p', CBOR.encode(0)],
						['t', CBOR.encode(null)],
						['v', fakeLink],
					]),
				]),
			],
			['l', CBOR.encode(null)],
		]);
		expect(() => MSTNode.deserialize(badValue)).toThrow(InvalidMstNodeError);

		// fake link in `e[0].t`
		const badSubtree = rawCborMap([
			[
				'e',
				concat([
					new Uint8Array([0x81]),
					rawCborMap([
						['k', CBOR.encode(CBOR.toBytes(encodeUtf8(KEY_A)))],
						['p', CBOR.encode(0)],
						['t', fakeLink],
						['v', CBOR.encode(VALUE_CID)],
					]),
				]),
			],
			['l', CBOR.encode(null)],
		]);
		expect(() => MSTNode.deserialize(badSubtree)).toThrow(InvalidMstNodeError);

		// fake bytes in `e[0].k`
		const badKeyBytes = rawCborMap([
			[
				'e',
				concat([
					new Uint8Array([0x81]),
					rawCborMap([
						['k', fakeBytes],
						['p', CBOR.encode(0)],
						['t', CBOR.encode(null)],
						['v', CBOR.encode(VALUE_CID)],
					]),
				]),
			],
			['l', CBOR.encode(null)],
		]);
		expect(() => MSTNode.deserialize(badKeyBytes)).toThrow(InvalidMstNodeError);
	});
});
