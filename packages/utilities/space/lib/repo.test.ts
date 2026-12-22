import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import * as STAR from '@atcute/star';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { SpaceRepoVerificationError } from './errors.ts';
import {
	MAX_RECORD_SIZE,
	SPACE_REPO_STAR_TYPE,
	collectSpaceRepo,
	readSpaceRepo,
	serializeSpaceRecord,
	writeSpaceRepoArchive,
	writeSpaceRepoStream,
} from './repo.ts';

const SPACE = 'at:space/did:example:space/app.bsky.group/test' as const;
const REPO = 'did:example:alice' as const;
const REV = '3kbcq3p7ad42b' as const;

const toStream = (bytes: Uint8Array, chunkSize = 17): ReadableStream<Uint8Array> => {
	return new ReadableStream({
		start(controller) {
			for (let i = 0; i < bytes.length; i += chunkSize) {
				controller.enqueue(bytes.subarray(i, i + chunkSize));
			}
			controller.close();
		},
	});
};

/** writes an archive as is, without the checks made by `writeSpaceRepoArchive()` */
const writeRaw = async (
	records: [key: string, value: Uint8Array][],
	meta: Record<string, unknown> = {},
): Promise<Uint8Array> => {
	const chunks = await Array.fromAsync(
		STAR.writeStarStream(
			{
				$type: SPACE_REPO_STAR_TYPE,
				ver: 1,
				space: SPACE,
				repo: REPO,
				rev: REV,
				data: CBOR.toBytes(new Uint8Array(32)),
				...meta,
			},
			records.map(([key, value]) => ({ key: encodeUtf8(key), value })),
		),
	);

	return concat(chunks);
};

describe('space repo STAR archives', () => {
	it('writes and verifies a repo archive via buffer and stream', async () => {
		const { commit, state, archive } = await writeSpaceRepoArchive({
			space: SPACE,
			repo: REPO,
			rev: REV,
			records: [
				{ collection: 'app.bsky.feed.post', rkey: 'b', value: { text: 'world' } },
				{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: 'hello' } },
			],
		});

		const bufRes = await collectSpaceRepo(archive, { space: SPACE, repo: REPO, rev: REV });
		expect(bufRes.commit).toEqual(commit);
		expect(bufRes.lthash.state()).toEqual(state);
		expect(bufRes.records.map((r) => `${r.collection}/${r.rkey}`)).toEqual([
			'app.bsky.feed.post/a',
			'app.bsky.feed.post/b',
		]);
		expect(bufRes.records[0]!.value).toEqual({ text: 'hello' });

		const streamRes = await collectSpaceRepo(toStream(archive), {
			space: SPACE,
			repo: REPO,
			data: commit.data,
		});
		expect(streamRes.lthash.state()).toEqual(state);
		expect(streamRes.records).toHaveLength(2);

		const iterableRes = await collectSpaceRepo([archive.subarray(0, 17), archive.subarray(17)], {
			space: SPACE,
			repo: REPO,
		});
		expect(iterableRes.lthash.state()).toEqual(state);
		expect(iterableRes.records).toHaveLength(2);
	});

	it('streams via writeSpaceRepoStream, exposes lthash() after for-await, and rejects out-of-order records', async () => {
		const r1 = serializeSpaceRecord('app.bsky.feed.post', 'a', { text: 'one' });
		const r2 = serializeSpaceRecord('app.bsky.feed.post', 'b', { text: 'two' });
		const { commit, state } = await writeSpaceRepoArchive({
			space: SPACE,
			repo: REPO,
			rev: REV,
			records: [
				{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: 'one' } },
				{ collection: 'app.bsky.feed.post', rkey: 'b', value: { text: 'two' } },
			],
		});

		const reader = await readSpaceRepo(writeSpaceRepoStream(commit, [r1, r2]));
		expect(reader.commit).toEqual(commit);
		expect(() => reader.lthash()).toThrow(SpaceRepoVerificationError);

		const seen: string[] = [];
		for await (const entry of reader.records) {
			seen.push(CID.toString(entry.cid));
		}
		expect(seen).toEqual([CID.toString(r1.cid), CID.toString(r2.cid)]);
		expect(reader.lthash().state()).toEqual(state);

		// out-of-order writer rejects
		await expect(async () => {
			for await (const _ of writeSpaceRepoStream(commit, [r2, r1])) {
				// consume
			}
		}).rejects.toThrow(/out of order/);
	});

	it('rejects tampered commit data and mismatched expected commit', async () => {
		const { archive } = await writeSpaceRepoArchive({
			space: SPACE,
			repo: REPO,
			rev: REV,
			records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: 'hello' } }],
		});

		await expect(
			collectSpaceRepo(archive, {
				space: 'at:space/did:example:other/app.bsky.group/test',
			}),
		).rejects.toThrow(SpaceRepoVerificationError);

		await expect(collectSpaceRepo(archive, { repo: 'did:example:bob' })).rejects.toThrow(
			SpaceRepoVerificationError,
		);

		// build archive with wrong data digest
		const badChunks: Uint8Array[] = [];
		for await (const chunk of STAR.writeStarStream(
			{
				$type: SPACE_REPO_STAR_TYPE,
				ver: 1,
				space: SPACE,
				repo: REPO,
				rev: REV,
				data: CBOR.toBytes(new Uint8Array(32).fill(9)),
			},
			[{ key: encodeUtf8('app.bsky.feed.post/a'), value: CBOR.encode({ text: 'hello' }) }],
		)) {
			badChunks.push(chunk);
		}

		await expect(collectSpaceRepo(concat(badChunks))).rejects.toThrow(/records do not match/);
	});

	describe('malformed archives', () => {
		const RECORD: [key: string, value: Uint8Array] = ['app.bsky.feed.post/a', CBOR.encode({ text: 'hello' })];

		it.each<[name: string, meta: Record<string, unknown>]>([
			['type', { $type: 'atproto-space-meta' }],
			['version', { ver: 2 }],
			['space', { space: 'at://did:example:space' }],
			['repo', { repo: 'alice' }],
			['rev', { rev: 'latest' }],
			['data', { data: 'abc' }],
		])('rejects an invalid %s', async (_name, meta) => {
			await expect(collectSpaceRepo(await writeRaw([RECORD], meta))).rejects.toThrow(
				/invalid repo (metadata|archive)|unsupported/,
			);
		});

		it.each<[name: string, records: [key: string, value: Uint8Array][], message: RegExp]>([
			['out of order', [['app.bsky.feed.post/b', RECORD[1]], RECORD], /out of order/],
			['given twice', [RECORD, RECORD], /out of order/],
			['with an invalid path', [['nope', RECORD[1]]], /path/],
			['which are not maps', [[RECORD[0], CBOR.encode([])]], /invalid record at/],
			['which are not CBOR', [[RECORD[0], Uint8Array.of(0xa1)]], /invalid record cbor/],
			['which are too large', [[RECORD[0], new Uint8Array(MAX_RECORD_SIZE + 1)]], /invalid repo archive/],
		])('rejects records %s', async (_name, records, message) => {
			const collected = collectSpaceRepo(await writeRaw(records));

			await expect(collected).rejects.toThrow(SpaceRepoVerificationError);
			await expect(collected).rejects.toThrow(message);
		});

		it.each<[name: string, alter: (archive: Uint8Array) => Uint8Array]>([
			['cut off within a record', (archive) => archive.subarray(0, -10)],
			['missing its end', (archive) => archive.subarray(0, -1)],
			['followed by more', (archive) => concat([archive, Uint8Array.of(0)])],
			['empty', () => new Uint8Array()],
		])('rejects an archive which is %s', async (_name, alter) => {
			const { archive } = await writeSpaceRepoArchive({
				space: SPACE,
				repo: REPO,
				rev: REV,
				records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: 'hello' } }],
			});

			await expect(collectSpaceRepo(alter(archive))).rejects.toThrow(/invalid repo archive/);
		});
	});

	it('rejects duplicate records on write', async () => {
		await expect(
			writeSpaceRepoArchive({
				space: SPACE,
				repo: REPO,
				rev: REV,
				records: [
					{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: '1' } },
					{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: '2' } },
				],
			}),
		).rejects.toThrow(/duplicate record path/);
	});

	it('rejects records exceeding profile key or value limits on write', async () => {
		const { commit } = await writeSpaceRepoArchive({
			space: SPACE,
			repo: REPO,
			rev: REV,
			records: [],
		});

		const oversizedRkey = 'a'.repeat(4 * 1024);
		const oversizedBytes = new Uint8Array(MAX_RECORD_SIZE + 1);

		await expect(async () => {
			for await (const _ of writeSpaceRepoStream(commit, [
				{ collection: 'app.bsky.feed.post', rkey: oversizedRkey, bytes: CBOR.encode({ ok: true }) },
			])) {
				// consume
			}
		}).rejects.toThrow(SpaceRepoVerificationError);

		await expect(async () => {
			for await (const _ of writeSpaceRepoStream(commit, [
				{ collection: 'app.bsky.feed.post', rkey: 'a', bytes: oversizedBytes },
			])) {
				// consume
			}
		}).rejects.toThrow(SpaceRepoVerificationError);

		await expect(
			writeSpaceRepoArchive({
				space: SPACE,
				repo: REPO,
				rev: REV,
				records: [{ collection: 'app.bsky.feed.post', rkey: oversizedRkey, value: { ok: true } }],
			}),
		).rejects.toThrow(SpaceRepoVerificationError);

		await expect(
			writeSpaceRepoArchive({
				space: SPACE,
				repo: REPO,
				rev: REV,
				records: [
					{
						collection: 'app.bsky.feed.post',
						rkey: 'a',
						value: { blob: CBOR.toBytes(new Uint8Array(MAX_RECORD_SIZE)) },
					},
				],
			}),
		).rejects.toThrow(SpaceRepoVerificationError);
	});
});
