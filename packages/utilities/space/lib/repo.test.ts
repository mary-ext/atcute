import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import * as STAR from '@atcute/star';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import {
	SPACE_REPO_STAR_TYPE,
	collectVerifiedSpaceRepo,
	readVerifiedSpaceRepo,
	readVerifiedSpaceRepoStream,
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

		const syncRes = readVerifiedSpaceRepo(archive, { space: SPACE, repo: REPO, rev: REV });
		expect(syncRes.ok).toBe(true);
		if (!syncRes.ok) {
			return;
		}
		expect(syncRes.value.commit).toEqual(commit);
		expect(syncRes.value.state).toEqual(state);
		expect(syncRes.value.records.map((r) => `${r.collection}/${r.rkey}`)).toEqual([
			'app.bsky.feed.post/a',
			'app.bsky.feed.post/b',
		]);
		expect(syncRes.value.records[0]!.value).toEqual({ text: 'hello' });

		const streamRes = await collectVerifiedSpaceRepo(toStream(archive), {
			space: SPACE,
			repo: REPO,
			data: commit.data,
		});
		expect(streamRes.ok).toBe(true);
		if (streamRes.ok) {
			expect(streamRes.value.state).toEqual(state);
			expect(streamRes.value.records).toHaveLength(2);
		}
	});

	it('streams via writeSpaceRepoStream and rejects out-of-order records', async () => {
		const r1 = serializeSpaceRecord('app.bsky.feed.post', 'a', { text: 'one' });
		const r2 = serializeSpaceRecord('app.bsky.feed.post', 'b', { text: 'two' });
		const { commit } = await writeSpaceRepoArchive({
			space: SPACE,
			repo: REPO,
			rev: REV,
			records: [
				{ collection: 'app.bsky.feed.post', rkey: 'a', value: { text: 'one' } },
				{ collection: 'app.bsky.feed.post', rkey: 'b', value: { text: 'two' } },
			],
		});

		const chunks: Uint8Array[] = [];
		for await (const chunk of writeSpaceRepoStream(commit, [r1, r2])) {
			chunks.push(chunk);
		}
		const full = concat(chunks);

		const reader = await readVerifiedSpaceRepoStream(toStream(full));
		expect(reader.commit).toEqual(commit);
		const seen: string[] = [];
		for await (const entry of reader.records) {
			seen.push(CID.toString(entry.cid));
		}
		expect(seen).toEqual([CID.toString(r1.cid), CID.toString(r2.cid)]);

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

		const wrongSpace = readVerifiedSpaceRepo(archive, {
			space: 'at:space/did:example:other/app.bsky.group/test',
		});
		expect(wrongSpace.ok).toBe(false);

		const wrongRepo = readVerifiedSpaceRepo(archive, { repo: 'did:example:bob' });
		expect(wrongRepo.ok).toBe(false);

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

		const badRes = readVerifiedSpaceRepo(concat(badChunks));
		expect(badRes.ok).toBe(false);
		if (!badRes.ok) {
			expect(badRes.error.message).toMatch(/records do not match/);
		}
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
});
