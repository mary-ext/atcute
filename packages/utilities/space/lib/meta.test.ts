import * as CBOR from '@atcute/cbor';
import type { Did, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import * as STAR from '@atcute/star';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import {
	type SpaceMetaArchive,
	readSpaceMetaArchive,
	readSpaceMetaStream,
	writeSpaceMetaArchive,
	writeSpaceMetaStream,
} from './meta.ts';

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

	it('sorts sections and round-trips through sync and stream readers', async () => {
		const bytes = await writeSpaceMetaArchive(archive);
		const syncRes = readSpaceMetaArchive(bytes);
		expect(syncRes.ok).toBe(true);
		if (syncRes.ok) {
			expect(syncRes.value).toEqual({
				...archive,
				policyState: [member('did:example:alice'), member('did:example:carol')],
				writers: [writer('did:example:alice'), writer('did:example:carol')],
			});
		}

		const streamChunks: Uint8Array[] = [];
		for await (const chunk of writeSpaceMetaStream(archive)) {
			streamChunks.push(chunk);
		}
		const streamBytes = concat(streamChunks);
		expect(streamBytes).toEqual(bytes);

		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(streamBytes);
				controller.close();
			},
		});
		const streamRes = await readSpaceMetaStream(stream);
		expect(streamRes.ok).toBe(true);
		if (streamRes.ok) {
			expect(streamRes.value.writers).toHaveLength(2);
		}
	});

	it('round-trips a space with no policy state or writers', async () => {
		const empty: SpaceMetaArchive = { space: SPACE, policy: POLICY, policyState: [], writers: [] };
		const res = readSpaceMetaArchive(await writeSpaceMetaArchive(empty));
		expect(res).toEqual({ ok: true, value: empty });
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
			const res = readSpaceMetaArchive(await rawArchive(pairs));
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error.message).toMatch(pattern);
			}
		}
	});

	it('rejects invalid metadata $type or ver', async () => {
		const wrongType = readSpaceMetaArchive(
			await rawArchive([['policy', POLICY]], { $type: 'atproto-space-repo' }),
		);
		expect(wrongType.ok).toBe(false);

		const wrongVer = readSpaceMetaArchive(await rawArchive([['policy', POLICY]], { ver: 2 }));
		expect(wrongVer.ok).toBe(false);
	});
});
