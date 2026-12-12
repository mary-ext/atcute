import { writeCarStream } from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import { toBytes } from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { type CidLink, fromCidLink, toCidLink, toString } from '@atcute/cid';
import { fromBase64 } from '@atcute/multibase';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { beforeAll, describe, expect, it } from 'vitest';

import {
	BlockMap,
	BlockMismatchError,
	CommitVerificationError,
	InvalidMstKeyError,
	InvalidMstNodeError,
	InvalidProofError,
	MissingBlockError,
	RepoError,
	VisitedCidError,
	encodeCommit,
	fromStream,
	fromUint8Array,
	readCommitOps,
	repoEntryTransform,
	verifyRecord,
} from './index.ts';
import { EMPTY_NODE_CID, MAX_MST_DEPTH, MAX_NODE_ENTRIES, MSTNode, type TreeEntry } from './mst/index.ts';
import type { Commit } from './types.ts';

const suffix = (str: string): TreeEntry['k'] => toBytes(encodeUtf8(str));

const SAMPLE_REPO_CAR = fromBase64(
	'OqJlcm9vdHOB2CpYJQABcRIgkD8I0DL+GsJ3OKREpf9k73yHguuSEYzEiXPGueoJg8FndmVy' +
		'c2lvbgGPAQFxEiDqG8o/D37K3hldhQTMRq9/Uvyf7X9evn9eB9ZdgpYq6qRlJHR5cGV2YXBw' +
		'LmJza3kuYWN0b3IucHJvZmlsZWljcmVhdGVkQXR4GDIwMjQtMDItMjRUMTI6MTU6NDEuMjE5' +
		'WmtkZXNjcmlwdGlvbm90ZXN0aW5nIGFjY291bnRrZGlzcGxheU5hbWVg4AEBcRIgkD8I0DL+' +
		'GsJ3OKREpf9k73yHguuSEYzEiXPGueoJg8GmY2RpZHggZGlkOnBsYzpzcmNxb3UybTd1cXVv' +
		'Z3lkNXhrNGI1eTVjcmV2bTNsNXE1ZmplbnRjMmRjc2lnWEDeWWEO5/vV6SmnbUrLRu9WhWqI' +
		'kHKANGFOin3xqFc4fgtuYzkbFXFJDMQU06nBWxict8FQ8Kas9Mr2fDAh++vVZGRhdGHYKlgl' +
		'AAFxEiB2ibkpj3r4cdTag9v2ipIe8fxyjUFOgCjZbtYnfhyJ2GRwcmV29md2ZXJzaW9uA6QB' +
		'AXESIHaJuSmPevhx1NqD2/aKkh7x/HKNQU6AKNlu1id+HInYomFlgaRha1gbYXBwLmJza3ku' +
		'YWN0b3IucHJvZmlsZS9zZWxmYXAAYXTYKlglAAFxEiBvSJJSaF/w/fee+UmoLV84FDwZRC7p' +
		'pJX484MghY0rM2F22CpYJQABcRIg6hvKPw9+yt4ZXYUEzEavf1L8n+1/Xr5/XgfWXYKWKuph' +
		'bPaBAQFxEiBvSJJSaF/w/fee+UmoLV84FDwZRC7ppJX484MghY0rM6JhZYGkYWtYIGFwcC5i' +
		'c2t5LmZlZWQucG9zdC8za201eW1rNGhoazJ6YXAAYXT2YXbYKlglAAFxEiDj+gU903L3F3Ar' +
		'WCg+aeQZYEiM3ooIxqHbVvbQPZvEbGFs9qECAXESIOP6BT3TcvcXcCtYKD5p5BlgSIzeigjG' +
		'odtW9tA9m8RspWR0ZXh0dWJlZXAgYm9vcCBAbWFyeS5teS5pZGUkdHlwZXJhcHAuYnNreS5m' +
		'ZWVkLnBvc3RlbGFuZ3OBYmVuZmZhY2V0c4GjZSR0eXBld2FwcC5ic2t5LnJpY2h0ZXh0LmZh' +
		'Y2V0ZWluZGV4omdieXRlRW5kFWlieXRlU3RhcnQKaGZlYXR1cmVzgaJjZGlkeCBkaWQ6cGxj' +
		'OmlhNzZrdm5uZGp1dGdlZGdneDJpYnJlbWUkdHlwZXgfYXBwLmJza3kucmljaHRleHQuZmFj' +
		'ZXQjbWVudGlvbmljcmVhdGVkQXR4GDIwMjQtMDItMjRUMTI6MTY6MjAuNjM3Wg',
);

const EXPECTED_SAMPLE_RECORDS = [
	{
		collection: 'app.bsky.actor.profile',
		rkey: 'self',
		cid: 'bafyreihkdpfd6d36zlpbsxmfatgenl37kl6j73l7l27h6xqh2zoyffrk5i',
		record: {
			$type: 'app.bsky.actor.profile',
			createdAt: '2024-02-24T12:15:41.219Z',
			displayName: '',
			description: 'testing account',
		},
	},
	{
		collection: 'app.bsky.feed.post',
		rkey: '3km5ymk4hhk2z',
		cid: 'bafyreihd7ict3u3s64lxak2yfa7gtzazmbeizxukbddkdw2w63id3g6enq',
		record: {
			$type: 'app.bsky.feed.post',
			createdAt: '2024-02-24T12:16:20.637Z',
			langs: ['en'],
			text: 'beep boop @mary.my.id',
			facets: [
				{
					$type: 'app.bsky.richtext.facet',
					index: {
						byteEnd: 21,
						byteStart: 10,
					},
					features: [
						{
							did: 'did:plc:ia76kvnndjutgedggx2ibrem',
							$type: 'app.bsky.richtext.facet#mention',
						},
					],
				},
			],
		},
	},
];

/**
 * builds a minimal CAR file containing a commit, single MST node, and one record block. the MST node has two
 * entries (different keys) pointing to the same record CID.
 */
const buildDuplicateCidCar = async (
	options: { extraRoot?: boolean; recordFirst?: boolean } = {},
): Promise<{
	car: Uint8Array<ArrayBuffer>;
	recordCid: string;
	record: Record<string, unknown>;
	keys: [string, string];
}> => {
	const { extraRoot = false, recordFirst = false } = options;

	const record = { $type: 'app.bsky.feed.post', text: 'hello', createdAt: '2025-01-01T00:00:00.000Z' };
	const recordBytes = CBOR.encode(record);
	const recordCid = CID.createSync(0x71, recordBytes);
	const recordLink = toCidLink(recordCid);

	// two different keys pointing to the same record CID
	const keys = ['app.bsky.feed.post/aaaa', 'app.bsky.feed.post/aaab'] as [string, string];
	const node = MSTNode.create(keys, [recordLink, recordLink], [null, null, null]);
	const nodeBytes = node.bytes;
	const nodeCid = fromCidLink(node.cid);

	const commit: Commit = {
		version: 3,
		did: 'did:plc:test',
		data: node.cid,
		rev: '1',
		prev: null,
		sig: toBytes(new Uint8Array(64)),
	};
	const commitBytes = CBOR.encode(commit);
	const commitCid = CID.createSync(0x71, commitBytes);
	const commitLink = toCidLink(commitCid);

	const blocks = recordFirst
		? [
				{ cid: recordCid.bytes, data: recordBytes },
				{ cid: commitCid.bytes, data: commitBytes },
				{ cid: nodeCid.bytes, data: nodeBytes },
			]
		: [
				{ cid: commitCid.bytes, data: commitBytes },
				{ cid: nodeCid.bytes, data: nodeBytes },
				{ cid: recordCid.bytes, data: recordBytes },
			];

	const chunks = await Array.fromAsync(
		writeCarStream(extraRoot ? [commitLink, toCidLink(nodeCid)] : [commitLink], blocks),
	);

	return {
		car: concat(chunks),
		recordCid: toString(recordCid),
		record,
		keys,
	};
};

describe('fromUint8Array', () => {
	it('decodes atproto car files and exposes commit metadata', () => {
		const repo = fromUint8Array(SAMPLE_REPO_CAR);

		expect(repo.commit.version).toBe(3);
		expect(repo.commit.did).toBe('did:plc:srcqou2m7uquogyd5xk4b5y5');
		expect(repo.commit.rev).toBe('3l5q5fjentc2d');
		expect(repo.commitCid.$link).toBe('bafyreieqh4enamx6dlbhoofeiss76zhppsdyf24scggmjclty246ucmdye');

		const result = Array.from(repo, (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
			cid: toString(fromCidLink(entry.cid)),
			record: entry.record,
		}));

		expect(result).toEqual(EXPECTED_SAMPLE_RECORDS);

		// SyncRepoReader can be iterated more than once
		expect(Array.from(repo)).toHaveLength(2);
	});

	it('exposes indexed blocks and lazy MST tree for direct lookups and collection ranges', () => {
		const repo = fromUint8Array(SAMPLE_REPO_CAR);

		expect(repo.blocks.has(repo.commitCid)).toBe(true);
		expect(repo.blocks.has(repo.commit.data)).toBe(true);
		expect(repo.blocks).toBe(repo.blocks);
		expect(repo.tree).toBe(repo.tree);
		expect(repo.tree.root.$link).toBe(repo.commit.data.$link);

		const profileCid = repo.tree.get('app.bsky.actor.profile/self');
		expect(profileCid?.$link).toBe(EXPECTED_SAMPLE_RECORDS[0]!.cid);
		expect(CBOR.decode(repo.blocks.get(profileCid!)!)).toEqual(EXPECTED_SAMPLE_RECORDS[0]!.record);

		const posts = Array.from(repo.tree.entries({ prefix: 'app.bsky.feed.post/' }));
		expect(posts.map(([k, c]) => [k, c.$link])).toEqual([
			['app.bsky.feed.post/3km5ymk4hhk2z', EXPECTED_SAMPLE_RECORDS[1]!.cid],
		]);
		expect(repo.tree.get('app.bsky.feed.post/nonexistent')).toBeNull();
	});

	it('decodes an empty repository (0 records) in both readers', async () => {
		const car = await buildNodeCar([]);

		const syncRepo = fromUint8Array(car);
		expect(syncRepo.commit.did).toBe('did:plc:test');
		expect(Array.from(syncRepo)).toEqual([]);

		await using streamRepo = fromStream(new Blob([car]).stream());
		const { commit } = await streamRepo.commit();
		expect(commit.did).toBe('did:plc:test');
		expect(await Array.fromAsync(streamRepo)).toEqual([]);
		expect(streamRepo.missingBlocks).toEqual([]);
	});
});

describe('fromStream', () => {
	it('decodes atproto car files', async () => {
		const blob = new Blob([SAMPLE_REPO_CAR]);
		const stream = blob.stream();

		await using repo = fromStream(stream);

		const result = await Array.fromAsync(repo, (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
			cid: toString(fromCidLink(entry.cid)),
			record: entry.record,
		}));

		expect(repo.missingBlocks).toEqual([]);
		expect(result).toEqual(EXPECTED_SAMPLE_RECORDS);

		const { commit, cid } = await repo.commit();
		expect(commit.did).toBe('did:plc:srcqou2m7uquogyd5xk4b5y5');
		expect(cid.$link).toBe('bafyreieqh4enamx6dlbhoofeiss76zhppsdyf24scggmjclty246ucmdye');
	});

	it('resolves commit() before iteration even when commit is not the first block', async () => {
		const blob = new Blob([SAMPLE_REPO_CAR]);
		await using repo = fromStream(blob.stream());

		const { commit, cid } = await repo.commit();
		expect(commit.did).toBe('did:plc:srcqou2m7uquogyd5xk4b5y5');
		expect(commit.rev).toBe('3l5q5fjentc2d');
		expect(cid.$link).toBe('bafyreieqh4enamx6dlbhoofeiss76zhppsdyf24scggmjclty246ucmdye');

		const result = await Array.fromAsync(repo, (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
			cid: toString(fromCidLink(entry.cid)),
			record: entry.record,
		}));

		expect(repo.missingBlocks).toEqual([]);
		expect(result).toEqual(EXPECTED_SAMPLE_RECORDS);
	});

	it('throws MissingBlockError from commit() when the commit block is missing', async () => {
		const dummyBytes = CBOR.encode({ hello: 'world' });
		const dummyCid = CID.createSync(0x71, dummyBytes);
		const missingRoot = toCidLink(CID.createSync(0x71, CBOR.encode({ missing: true })));

		const car = concat(
			await Array.fromAsync(writeCarStream([missingRoot], [{ cid: dummyCid.bytes, data: dummyBytes }])),
		);

		await using repo = fromStream(new Blob([car]).stream());
		await expect(repo.commit()).rejects.toThrow(MissingBlockError);
	});
});

describe('repoEntryTransform', () => {
	it('decodes atproto car files', async () => {
		const blob = new Blob([SAMPLE_REPO_CAR]);
		const stream = blob.stream().pipeThrough(repoEntryTransform());

		const result = await Array.fromAsync(stream, (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
			cid: toString(fromCidLink(entry.cid)),
			record: entry.record,
		}));

		expect(result).toEqual(EXPECTED_SAMPLE_RECORDS);
	});
});

describe('duplicate CID handling', () => {
	it('fromUint8Array yields both records when two keys share a CID', async () => {
		const { car, recordCid, record } = await buildDuplicateCidCar();

		const result = Array.from(fromUint8Array(car), (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
			cid: toString(fromCidLink(entry.cid)),
			record: entry.record,
		}));

		expect(result).toEqual([
			{ collection: 'app.bsky.feed.post', rkey: 'aaaa', cid: recordCid, record },
			{ collection: 'app.bsky.feed.post', rkey: 'aaab', cid: recordCid, record },
		]);
	});

	it('fromStream yields both records when two keys share a CID (record after or before MST)', async () => {
		for (const recordFirst of [false, true]) {
			const { car, recordCid, record } = await buildDuplicateCidCar({ recordFirst });

			const blob = new Blob([car]);
			await using repo = fromStream(blob.stream());

			const result = await Array.fromAsync(repo, (entry) => ({
				collection: entry.collection,
				rkey: entry.rkey,
				cid: toString(fromCidLink(entry.cid)),
				record: entry.record,
			}));

			expect(repo.missingBlocks).toEqual([]);
			expect(result).toEqual([
				{ collection: 'app.bsky.feed.post', rkey: 'aaaa', cid: recordCid, record },
				{ collection: 'app.bsky.feed.post', rkey: 'aaab', cid: recordCid, record },
			]);
		}
	});
});

// replaces the final record's bytes without updating its CID
const tamper = (car: Uint8Array<ArrayBuffer>, record: Record<string, unknown>): Uint8Array<ArrayBuffer> => {
	const original = CBOR.encode(record);
	const forged = CBOR.encode({ ...record, text: 'hellp' });

	// same length, so every offset in the archive stays valid
	expect(forged.length).toBe(original.length);

	const tampered = car.slice();
	tampered.set(forged, car.length - original.length);
	return tampered;
};

describe('block verification', () => {
	it('fromUint8Array rejects a record that does not match its cid', async () => {
		const { car, record } = await buildDuplicateCidCar();

		expect(() => Array.from(fromUint8Array(tamper(car, record)))).toThrow(BlockMismatchError);
	});

	it('fromStream rejects a record that does not match its cid', async () => {
		const { car, record } = await buildDuplicateCidCar();

		await using repo = fromStream(new Blob([tamper(car, record)]).stream());
		await expect(Array.fromAsync(repo)).rejects.toThrow(BlockMismatchError);
	});

	it('fromUint8Array can skip verification', async () => {
		const { car, record } = await buildDuplicateCidCar();

		expect(Array.from(fromUint8Array(tamper(car, record), { verifyBlocks: false }))).toHaveLength(2);
	});

	it('RepoEntry.record caches the decoded value across accesses', async () => {
		const { car } = await buildDuplicateCidCar();
		const [entry] = Array.from(fromUint8Array(car));

		expect(entry).toBeDefined();
		expect(entry!.record).toBe(entry!.record);
	});

	it('fromStream can skip verification', async () => {
		const { car, record } = await buildDuplicateCidCar();

		await using repo = fromStream(new Blob([tamper(car, record)]).stream(), { verifyBlocks: false });
		await expect(Array.fromAsync(repo)).resolves.toHaveLength(2);
	});

	it('rejects raw (0x55) blocks referenced as repo records', async () => {
		const rawBytes = encodeUtf8('not dag-cbor');
		const rawCid = CID.createSync(CID.CODEC_RAW, rawBytes);
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: toCidLink(rawCid), t: null }],
			[{ cid: rawCid.bytes, data: rawBytes }],
		);

		expect(() => Array.from(fromUint8Array(car))).toThrow(RepoError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(RepoError);
		await expect(
			verifyRecord({ carBytes: car, collection: 'app.bsky.feed.post', rkey: 'aaaa', publicKey: null }),
		).rejects.toThrow(RepoError);
	});
});

describe('multiple roots', () => {
	it('fromUint8Array reads a car with more than one root', async () => {
		const { car } = await buildDuplicateCidCar({ extraRoot: true });

		const result = Array.from(fromUint8Array(car), (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
		}));

		expect(result).toEqual([
			{ collection: 'app.bsky.feed.post', rkey: 'aaaa' },
			{ collection: 'app.bsky.feed.post', rkey: 'aaab' },
		]);
	});

	it('fromStream reads a car with more than one root', async () => {
		const { car } = await buildDuplicateCidCar({ extraRoot: true });

		const blob = new Blob([car]);
		await using repo = fromStream(blob.stream());

		const result = await Array.fromAsync(repo, (entry) => ({
			collection: entry.collection,
			rkey: entry.rkey,
		}));

		expect(repo.missingBlocks).toEqual([]);
		expect(result).toEqual([
			{ collection: 'app.bsky.feed.post', rkey: 'aaaa' },
			{ collection: 'app.bsky.feed.post', rkey: 'aaab' },
		]);
	});
});

/**
 * builds a car with a single, hand-crafted (possibly malformed) MST node as the root's data. any additional
 * record blocks referenced by the node's entries should be passed so the walk can resolve them.
 */
const buildNodeCar = async (
	entries: TreeEntry[],
	records: { cid: Uint8Array; data: Uint8Array }[] = [],
): Promise<Uint8Array<ArrayBuffer>> => {
	const nodeBytes = CBOR.encode({ e: entries, l: null });
	const nodeCid = CID.createSync(0x71, nodeBytes);

	const commit: Commit = {
		version: 3,
		did: 'did:plc:test',
		data: toCidLink(nodeCid),
		rev: '1',
		prev: null,
		sig: toBytes(new Uint8Array(64)),
	};
	const commitBytes = CBOR.encode(commit);
	const commitCid = CID.createSync(0x71, commitBytes);

	const chunks = await Array.fromAsync(
		writeCarStream(
			[toCidLink(commitCid)],
			[{ cid: commitCid.bytes, data: commitBytes }, { cid: nodeCid.bytes, data: nodeBytes }, ...records],
		),
	);

	return concat(chunks);
};

describe('malformed mst nodes', () => {
	let value: CidLink;
	let record: { cid: Uint8Array; data: Uint8Array };

	beforeAll(() => {
		const data = CBOR.encode({ $type: 'app.bsky.feed.post' });
		const cid = CID.createSync(0x71, data);

		value = toCidLink(cid);
		record = { cid: cid.bytes, data };
	});

	it('rejects a key prefix length larger than the previous key', async () => {
		const car = await buildNodeCar([{ p: 5, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null }]);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstNodeError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstNodeError);
	});

	it('rejects suboptimal (non-maximal) prefix compaction', async () => {
		const car = await buildNodeCar(
			[
				{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null },
				{ p: 0, k: suffix('app.bsky.feed.post/aaab'), v: value, t: null },
			],
			[record],
		);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstNodeError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstNodeError);
	});

	it('rejects entries that are out of sort order', async () => {
		const car = await buildNodeCar(
			[
				{ p: 0, k: suffix('app.bsky.feed.post/zzzz'), v: value, t: null },
				{ p: 19, k: suffix('aaaa'), v: value, t: null },
			],
			[record],
		);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstNodeError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstNodeError);
	});

	it('rejects a repo path with more than two segments', async () => {
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa/bbbb'), v: value, t: null }],
			[record],
		);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstKeyError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstKeyError);
	});

	it('rejects a repo path with an empty record key', async () => {
		const car = await buildNodeCar([{ p: 0, k: suffix('app.bsky.feed.post/'), v: value, t: null }], [record]);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstKeyError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstKeyError);
	});
});

/** builds a car whose MST is a left-spine chain of `chainLength` nodes, bottoming out in one record entry */
const buildDeepCar = async (chainLength: number): Promise<Uint8Array<ArrayBuffer>> => {
	const recordData = CBOR.encode({ $type: 'app.bsky.feed.post' });
	const recordCid = CID.createSync(0x71, recordData);

	const blocks: { cid: Uint8Array; data: Uint8Array }[] = [{ cid: recordCid.bytes, data: recordData }];

	const leafBytes = CBOR.encode({
		e: [{ k: toBytes(encodeUtf8('app.bsky.feed.post/aaaa')), p: 0, t: null, v: toCidLink(recordCid) }],
		l: null,
	});
	let childCid = CID.createSync(0x71, leafBytes);
	blocks.push({ cid: childCid.bytes, data: leafBytes });

	for (let i = 0; i < chainLength; i++) {
		const nodeBytes = CBOR.encode({ e: [], l: toCidLink(childCid) });
		childCid = CID.createSync(0x71, nodeBytes);
		blocks.push({ cid: childCid.bytes, data: nodeBytes });
	}

	const commit: Commit = {
		version: 3,
		did: 'did:plc:test',
		data: toCidLink(childCid),
		rev: '1',
		prev: null,
		sig: toBytes(new Uint8Array(64)),
	};
	const commitBytes = CBOR.encode(commit);
	const commitCid = CID.createSync(0x71, commitBytes);

	const chunks = await Array.fromAsync(
		writeCarStream([toCidLink(commitCid)], [{ cid: commitCid.bytes, data: commitBytes }, ...blocks]),
	);
	return concat(chunks);
};

/**
 * builds a diamond DAG CAR (two nodes per level, each pointing at both nodes of the level below). 2 * depth
 * blocks describe 2^depth leaves.
 */
const buildDiamondCar = async (depth: number): Promise<Uint8Array<ArrayBuffer>> => {
	const recordData = CBOR.encode({ $type: 'com.example.dummy' });
	const recordCid = CID.createSync(0x71, recordData);
	const value = toCidLink(recordCid);

	const blocks: { cid: Uint8Array; data: Uint8Array }[] = [{ cid: recordCid.bytes, data: recordData }];

	let level: CidLink[] = [];
	for (let j = 0; j < 2; j++) {
		const bytes = CBOR.encode({
			l: null,
			e: [{ p: 0, k: suffix(`com.example.lvl0/${j}`), v: value, t: null }],
		});
		const cid = CID.createSync(0x71, bytes);
		blocks.push({ cid: cid.bytes, data: bytes });
		level.push(toCidLink(cid));
	}

	for (let i = 1; i < depth; i++) {
		const next: CidLink[] = [];
		for (let j = 0; j < 2; j++) {
			const bytes = CBOR.encode({
				l: level[j]!,
				e: [{ p: 0, k: suffix(`com.example.lvl${i}/${j}`), v: value, t: level[(j + 1) % 2]! }],
			});
			const cid = CID.createSync(0x71, bytes);
			blocks.push({ cid: cid.bytes, data: bytes });
			next.push(toCidLink(cid));
		}
		level = next;
	}

	const commit: Commit = {
		version: 3,
		did: 'did:plc:test',
		data: level[0]!,
		rev: '1',
		prev: null,
		sig: toBytes(new Uint8Array(64)),
	};
	const commitBytes = CBOR.encode(commit);
	const commitCid = CID.createSync(0x71, commitBytes);

	const chunks = await Array.fromAsync(
		writeCarStream([toCidLink(commitCid)], [{ cid: commitCid.bytes, data: commitBytes }, ...blocks]),
	);
	return concat(chunks);
};

/** builds a CAR with one wide node whose every entry points to the same shared leafless chain */
const buildSharedChainCar = async (width: number, chainLen: number): Promise<Uint8Array<ArrayBuffer>> => {
	const recordData = CBOR.encode({ $type: 'com.example.dummy' });
	const recordCid = CID.createSync(0x71, recordData);
	const value = toCidLink(recordCid);

	const blocks: { cid: Uint8Array; data: Uint8Array }[] = [{ cid: recordCid.bytes, data: recordData }];

	const leafBytes = CBOR.encode({
		l: null,
		e: [{ p: 0, k: suffix('com.example.bottom/a'), v: value, t: null }],
	});
	let chainCid = CID.createSync(0x71, leafBytes);
	blocks.push({ cid: chainCid.bytes, data: leafBytes });

	for (let i = 0; i < chainLen; i++) {
		const bytes = CBOR.encode({ l: toCidLink(chainCid), e: [] });
		chainCid = CID.createSync(0x71, bytes);
		blocks.push({ cid: chainCid.bytes, data: bytes });
	}

	const entries: TreeEntry[] = [];
	let prev = '';
	for (let i = 0; i < width; i++) {
		const key = `com.example.wide/${String(i).padStart(6, '0')}`;
		let p = 0;
		while (p < prev.length && p < key.length && prev[p] === key[p]) {
			p++;
		}
		entries.push({ p, k: suffix(key.slice(p)), v: value, t: toCidLink(chainCid) });
		prev = key;
	}

	const rootBytes = CBOR.encode({ l: null, e: entries });
	const rootCid = CID.createSync(0x71, rootBytes);
	blocks.push({ cid: rootCid.bytes, data: rootBytes });

	const commit: Commit = {
		version: 3,
		did: 'did:plc:test',
		data: toCidLink(rootCid),
		rev: '1',
		prev: null,
		sig: toBytes(new Uint8Array(64)),
	};
	const commitBytes = CBOR.encode(commit);
	const commitCid = CID.createSync(0x71, commitBytes);

	const chunks = await Array.fromAsync(
		writeCarStream([toCidLink(commitCid)], [{ cid: commitCid.bytes, data: commitBytes }, ...blocks]),
	);
	return concat(chunks);
};

describe('resource limits & DAG rejection', () => {
	it('rejects a tree deeper than the recursion limit in both readers', async () => {
		const car = await buildDeepCar(MAX_MST_DEPTH + 2);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstNodeError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstNodeError);
	});

	it('rejects a node with more entries than the limit', async () => {
		const recordData = CBOR.encode({ $type: 'app.bsky.feed.post' });
		const recordCid = CID.createSync(0x71, recordData);
		const value = toCidLink(recordCid);

		const entries: TreeEntry[] = Array.from({ length: MAX_NODE_ENTRIES + 1 }, () => ({
			k: toBytes(encodeUtf8('app.bsky.feed.post/aaaa')),
			p: 0,
			t: null,
			v: value,
		}));
		const car = await buildNodeCar(entries, [{ cid: recordCid.bytes, data: recordData }]);

		expect(() => Array.from(fromUint8Array(car))).toThrow(InvalidMstNodeError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(InvalidMstNodeError);
	});

	it('rejects a diamond DAG with VisitedCidError in both readers', async () => {
		const car = await buildDiamondCar(40);

		expect(() => Array.from(fromUint8Array(car))).toThrow(VisitedCidError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(VisitedCidError);
	});

	it('rejects leafless subtrees shared between entries with VisitedCidError in both readers', async () => {
		const car = await buildSharedChainCar(50, 50);

		expect(() => Array.from(fromUint8Array(car))).toThrow(VisitedCidError);
		await expect(Array.fromAsync(fromStream(new Blob([car]).stream()))).rejects.toThrow(VisitedCidError);
	});
});

describe('verifyRecord', () => {
	let value: CidLink;
	let recordData: Uint8Array;
	let recordCid: CID.Cid;

	beforeAll(() => {
		recordData = CBOR.encode({ $type: 'app.bsky.feed.post', text: 'hi' });
		recordCid = CID.createSync(0x71, recordData);
		value = toCidLink(recordCid);
	});

	it('returns the record and commit for a valid inclusion proof', async () => {
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null }],
			[{ cid: recordCid.bytes, data: recordData }],
		);

		const result = await verifyRecord({
			carBytes: car,
			collection: 'app.bsky.feed.post',
			rkey: 'aaaa',
			publicKey: null,
		});

		expect(result.cid.$link).toBe(toString(recordCid));
		expect(result.bytes).toEqual(recordData);
		expect(result.record).toEqual({ $type: 'app.bsky.feed.post', text: 'hi' });
		expect(result.commit.did).toBe('did:plc:test');
		expect(result.commit.rev).toBe('1');
		expect(result.commitCid.$link).toMatch(/^bafyrei/);
	});

	it('descends sub-trees to find a nested record', async () => {
		const car = await buildDeepCar(3);

		const result = await verifyRecord({
			carBytes: car,
			collection: 'app.bsky.feed.post',
			rkey: 'aaaa',
			publicKey: null,
		});

		expect(result.record).toEqual({ $type: 'app.bsky.feed.post' });
	});

	it('throws InvalidProofError when the record is not present', async () => {
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null }],
			[{ cid: recordCid.bytes, data: recordData }],
		);

		await expect(
			verifyRecord({ carBytes: car, collection: 'app.bsky.feed.post', rkey: 'zzzz', publicKey: null }),
		).rejects.toThrow(InvalidProofError);
	});

	it('throws when a block does not match its cid', async () => {
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null }],
			[{ cid: recordCid.bytes, data: CBOR.encode({ $type: 'app.bsky.feed.post', text: 'tampered' }) }],
		);

		await expect(
			verifyRecord({ carBytes: car, collection: 'app.bsky.feed.post', rkey: 'aaaa', publicKey: null }),
		).rejects.toThrow(BlockMismatchError);
	});

	it('ignores mismatched blocks off the descended path', async () => {
		const forged = CID.fromDigest(CID.CODEC_DCBOR, new Uint8Array(32).fill(7));
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null }],
			[
				{ cid: recordCid.bytes, data: recordData },
				{ cid: forged.bytes, data: recordData },
			],
		);

		const result = await verifyRecord({
			carBytes: car,
			collection: 'app.bsky.feed.post',
			rkey: 'aaaa',
			publicKey: null,
		});
		expect(result.cid.$link).toBe(CID.toString(recordCid));
	});

	it('throws CommitVerificationError when the commit did does not match', async () => {
		const car = await buildNodeCar(
			[{ p: 0, k: suffix('app.bsky.feed.post/aaaa'), v: value, t: null }],
			[{ cid: recordCid.bytes, data: recordData }],
		);

		await expect(
			verifyRecord({
				carBytes: car,
				collection: 'app.bsky.feed.post',
				rkey: 'aaaa',
				did: 'did:plc:someoneelse',
				publicKey: null,
			}),
		).rejects.toThrow(CommitVerificationError);
	});
});

describe('readCommitOps', () => {
	it('decodes create, update, and delete ops from a #commit CAR', () => {
		const rec1Bytes = CBOR.encode({ $type: 'app.bsky.feed.post', text: 'created' });
		const rec1Cid = toCidLink(CID.createSync(CID.CODEC_DCBOR, rec1Bytes));
		const rec2Bytes = CBOR.encode({ $type: 'app.bsky.feed.post', text: 'updated' });
		const rec2Cid = toCidLink(CID.createSync(CID.CODEC_DCBOR, rec2Bytes));
		const prevCid = toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ old: true })));

		const { cid: commitCid, bytes: commitBytes } = encodeCommit({
			version: 3,
			did: 'did:plc:firehosetest',
			data: EMPTY_NODE_CID,
			rev: '3l5q5fjentc2a',
			prev: null,
			sig: toBytes(new Uint8Array(64)),
		});

		// include an unrelated corrupted block to confirm only commit + referenced op records are verified
		const unrelatedCid = toCidLink(CID.createSync(CID.CODEC_DCBOR, CBOR.encode({ mst: 'node' })));
		const blocks = new BlockMap([
			[commitCid, commitBytes],
			[rec1Cid, rec1Bytes],
			[rec2Cid, rec2Bytes],
			[unrelatedCid, CBOR.encode({ corrupted: true })],
		]).toCar([commitCid]);

		const res = readCommitOps({
			blocks,
			ops: [
				{ action: 'create', path: 'app.bsky.feed.post/1', cid: rec1Cid },
				{ action: 'update', path: 'app.bsky.feed.post/2', cid: rec2Cid },
				{ action: 'delete', path: 'app.bsky.feed.post/3', cid: null, prev: prevCid },
			],
		});

		expect(res.cid.$link).toBe(commitCid.$link);
		expect(res.commit.did).toBe('did:plc:firehosetest');
		expect(res.ops).toEqual([
			{
				action: 'create',
				path: 'app.bsky.feed.post/1',
				collection: 'app.bsky.feed.post',
				rkey: '1',
				cid: rec1Cid,
				bytes: rec1Bytes,
				record: { $type: 'app.bsky.feed.post', text: 'created' },
			},
			{
				action: 'update',
				path: 'app.bsky.feed.post/2',
				collection: 'app.bsky.feed.post',
				rkey: '2',
				cid: rec2Cid,
				prev: undefined,
				bytes: rec2Bytes,
				record: { $type: 'app.bsky.feed.post', text: 'updated' },
			},
			{
				action: 'delete',
				path: 'app.bsky.feed.post/3',
				collection: 'app.bsky.feed.post',
				rkey: '3',
				cid: null,
				prev: prevCid,
				bytes: null,
				record: undefined,
			},
		]);
	});

	it('throws on missing records, tampered blocks, invalid paths, and malformed ops', () => {
		const recBytes = CBOR.encode({ text: 'ok' });
		const recCid = toCidLink(CID.createSync(CID.CODEC_DCBOR, recBytes));
		const { cid: commitCid, bytes: commitBytes } = encodeCommit({
			version: 3,
			did: 'did:plc:firehosetest',
			data: EMPTY_NODE_CID,
			rev: '3l5q5fjentc2a',
			prev: null,
			sig: toBytes(new Uint8Array(64)),
		});

		const missingCar = new BlockMap([[commitCid, commitBytes]]).toCar([commitCid]);
		expect(() =>
			readCommitOps({
				blocks: missingCar,
				ops: [{ action: 'create', path: 'app.bsky.feed.post/1', cid: recCid }],
			}),
		).toThrow(MissingBlockError);

		const tamperedCar = new BlockMap([
			[commitCid, commitBytes],
			[recCid, CBOR.encode({ text: 'forged' })],
		]).toCar([commitCid]);
		expect(() =>
			readCommitOps({
				blocks: tamperedCar,
				ops: [{ action: 'create', path: 'app.bsky.feed.post/1', cid: recCid }],
			}),
		).toThrow(BlockMismatchError);
		expect(
			readCommitOps({
				blocks: tamperedCar,
				ops: [{ action: 'create', path: 'app.bsky.feed.post/1', cid: recCid }],
				verifyBlocks: false,
			}).ops[0]!.record,
		).toEqual({ text: 'forged' });

		expect(() =>
			readCommitOps({
				blocks: missingCar,
				ops: [{ action: 'delete', path: 'invalid-path', cid: null }],
			}),
		).toThrow(InvalidMstKeyError);

		expect(() =>
			readCommitOps({
				blocks: missingCar,
				ops: [{ action: 'create', path: 'app.bsky.feed.post/1', cid: null }],
			}),
		).toThrow(RepoError);

		expect(() =>
			readCommitOps({
				blocks: missingCar,
				ops: [{ action: 'bogus', path: 'app.bsky.feed.post/1', cid: null }],
			}),
		).toThrow(RepoError);
	});
});
