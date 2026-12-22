import * as CBOR from '@atcute/cbor';
import type { Did, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import * as STAR from '@atcute/star';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { SpaceMetaArchiveError } from './errors.ts';
import { type SpaceMetaArchive, readSpaceMeta, writeSpaceMeta } from './meta.ts';

const SPACE: SpaceRef = 'at:space/did:example:forum/com.example.forum/general';
const POLICY = { $type: 'com.example.policy', readAccess: 'members' };
const MEMBER = { $type: 'com.example.member', read: true, write: true };
const WRITER = {
	repoRev: '3kbcq3p7ad42b' as Tid,
	data: new Uint8Array(32).fill(1),
	spaceRev: '3kbcq3p7ad42c' as Tid,
};

const member = (did: string) => ({ key: `com.example.member/${did}`, value: MEMBER });
const writer = (did: Did) => ({ did, ...WRITER });

const rawArchive = async (
	pairs: [string, Record<string, unknown> | Uint8Array][],
	meta: Record<string, unknown> = {},
): Promise<Uint8Array> => {
	const chunks: Uint8Array[] = [];
	for await (const chunk of STAR.writeStarStream(
		{ $type: 'atproto-space-meta', ver: 1, space: SPACE, ...meta },
		pairs.map(([key, value]) => ({
			key: encodeUtf8(key),
			value: value instanceof Uint8Array ? value : CBOR.encode(value),
		})),
	)) {
		chunks.push(chunk);
	}
	return concat(chunks);
};

describe('space meta STAR archives', () => {
	const archive: SpaceMetaArchive = {
		space: SPACE,
		policy: POLICY,
		policyState: [member('did:example:carol'), member('did:example:alice')],
		writers: [writer('did:example:carol'), writer('did:example:alice')],
	};

	it('sorts sections and round-trips through Uint8Array and ReadableStream', async () => {
		const bytes = await writeSpaceMeta(archive);
		const parsed = await readSpaceMeta(bytes);
		expect(parsed).toEqual({
			...archive,
			policyState: [member('did:example:alice'), member('did:example:carol')],
			writers: [writer('did:example:alice'), writer('did:example:carol')],
		});

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		});
		const streamRes = await readSpaceMeta(stream);
		expect(streamRes.writers).toHaveLength(2);
	});

	it('round-trips a space with no policy state or writers', async () => {
		const empty: SpaceMetaArchive = { space: SPACE, policy: POLICY, policyState: [], writers: [] };
		const res = await readSpaceMeta(await writeSpaceMeta(empty));
		expect(res).toEqual(empty);
	});

	it('rejects missing policy, out-of-order sections, duplicate keys, and invalid writers', async () => {
		const cases: [string, [string, Record<string, unknown> | Uint8Array][], RegExp][] = [
			['missing policy', [['com.example.member/did:example:bob', MEMBER]], /missing policy/],
			[
				'policy state before policy',
				[
					['com.example.member/did:example:bob', MEMBER],
					['policy', POLICY],
				],
				/section out of order at policy/,
			],
			[
				'policy state after writers',
				[
					['policy', POLICY],
					['writer/did:example:bob', { ...WRITER, data: CBOR.toBytes(WRITER.data) }],
					['com.example.member/did:example:bob', MEMBER],
				],
				/section out of order at com\.example\.member/,
			],
			[
				'duplicate key',
				[
					['policy', POLICY],
					['com.example.member/did:example:bob', MEMBER],
					['com.example.member/did:example:bob', MEMBER],
				],
				/duplicate or out-of-order key/,
			],
			[
				'writers out of order',
				[
					['policy', POLICY],
					['writer/did:example:carol', { ...WRITER, data: CBOR.toBytes(WRITER.data) }],
					['writer/did:example:bob', { ...WRITER, data: CBOR.toBytes(WRITER.data) }],
				],
				/duplicate or out-of-order key: writer\/did:example:bob/,
			],
			[
				'invalid writer DID',
				[
					['policy', POLICY],
					['writer/bob', { ...WRITER, data: CBOR.toBytes(WRITER.data) }],
				],
				/invalid DID in writer key/,
			],
			['non-map value', [['policy', CBOR.encode('members')]], /value at policy is not a map/],
			['invalid CBOR', [['policy', Uint8Array.of(0xa1)]], /invalid cbor at policy/],
		];

		for (const [, pairs, pattern] of cases) {
			await expect(readSpaceMeta(await rawArchive(pairs))).rejects.toThrow(pattern);
		}
	});

	it('rejects invalid metadata $type or ver', async () => {
		await expect(
			readSpaceMeta(await rawArchive([['policy', POLICY]], { $type: 'atproto-space-repo' })),
		).rejects.toThrow(SpaceMetaArchiveError);

		await expect(readSpaceMeta(await rawArchive([['policy', POLICY]], { ver: 2 }))).rejects.toThrow(
			SpaceMetaArchiveError,
		);
	});

	it('rejects an invalid space', async () => {
		await expect(readSpaceMeta(await rawArchive([['policy', POLICY]], { space: 'nope' }))).rejects.toThrow(
			/invalid space$/,
		);
	});

	it.each([
		['repoRev', 'latest'],
		['spaceRev', undefined],
		['data', 'abc'],
	])('rejects a writer whose %s is %j', async (field, value) => {
		const { [field]: _, ...rest }: Record<string, unknown> = { ...WRITER, data: CBOR.toBytes(WRITER.data) };
		const archive = await rawArchive([
			['policy', POLICY],
			['writer/did:example:bob', value !== undefined ? { ...rest, [field]: value } : rest],
		]);

		await expect(readSpaceMeta(archive)).rejects.toThrow(`invalid "${field}"`);
	});

	it.each<[name: string, alter: (archive: Uint8Array) => Uint8Array]>([
		['cut off within an entry', (bytes) => bytes.subarray(0, -10)],
		['missing its end', (bytes) => bytes.subarray(0, -1)],
		['followed by more', (bytes) => concat([bytes, Uint8Array.of(0)])],
		['empty', () => new Uint8Array()],
	])('rejects an archive which is %s', async (_name, alter) => {
		await expect(readSpaceMeta(alter(await writeSpaceMeta(archive)))).rejects.toThrow(
			/invalid space meta archive/,
		);
	});

	it('rejects a key which is too long', async () => {
		const archive = await rawArchive([
			['policy', POLICY],
			[`com.example.member/${'a'.repeat(4 * 1024)}`, MEMBER],
		]);

		await expect(readSpaceMeta(archive)).rejects.toThrow(SpaceMetaArchiveError);
	});

	it('rejects entries exceeding profile key or value limits on write', async () => {
		await expect(
			writeSpaceMeta({
				space: SPACE,
				policy: POLICY,
				policyState: [{ key: `com.example.member/${'a'.repeat(4 * 1024)}`, value: MEMBER }],
				writers: [],
			}),
		).rejects.toThrow(SpaceMetaArchiveError);

		await expect(
			writeSpaceMeta({
				space: SPACE,
				policy: { ...POLICY, data: CBOR.toBytes(new Uint8Array(1024 * 1024)) },
				policyState: [],
				writers: [],
			}),
		).rejects.toThrow(SpaceMetaArchiveError);
	});
});
