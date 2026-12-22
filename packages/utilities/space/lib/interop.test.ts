import * as CID from '@atcute/cid';
import type { DidKeyString } from '@atcute/crypto';
import type { Did, SpaceRecordUri, SpaceRef } from '@atcute/lexicons/syntax';
import { fromBase16, fromBase64Pad, toBase64Pad } from '@atcute/multibase';

import { afterEach, describe, expect, it, vi } from 'vitest';

// one space as seen by the reference implementation, generated with `@atproto/space` 0.1.2
import reference from './_test-util/reference.json' with { type: 'json' };
import { verifySpaceCredential } from './credential.ts';
import { decapsulate } from './kem.ts';
import {
	COMMIT_MAC_PROFILE,
	RECORD_MAC_PROFILE,
	createCommitMacHeaders,
	createRecordMacHeaders,
	formatMacRequest,
	parseMacRequest,
	verifyCommit,
	verifyRecord,
} from './mac.ts';
import { readSpaceMeta, writeSpaceMeta } from './meta.ts';
import { type SpaceRepoCommit, collectSpaceRepo, writeSpaceRepoArchive } from './repo.ts';

// the vectors hold plain strings where the API takes branded ones
/* oxlint-disable typescript/no-unsafe-type-assertion */
const SPACE = reference.space as SpaceRef;
const REPO = reference.repo as Did;
const KEY_SHARE = reference.kem.keyShare as DidKeyString;
const SECRET = fromBase16(reference.kem.secret);

const COMMIT: SpaceRepoCommit = {
	ver: 1,
	space: SPACE,
	repo: REPO,
	rev: reference.repoArchive.rev,
	data: fromBase16(reference.repoArchive.data),
};
const RECORD_URI = reference.recordMac.uri as SpaceRecordUri;
/* oxlint-enable typescript/no-unsafe-type-assertion */

const readRepo = () => collectSpaceRepo(fromBase64Pad(reference.repoArchive.archive));

/** finds the record that the record MAC is for */
const findRecord = async () => {
	const { records } = await readRepo();
	return records.find(({ collection, rkey }) => RECORD_URI.endsWith(`/${collection}/${rkey}`))!;
};

afterEach(() => {
	vi.useRealTimers();
});

it('decapsulates the shared secret', async () => {
	const secret = await decapsulate(fromBase16(reference.kem.authorSecretKey), KEY_SHARE);

	expect(secret).toEqual(SECRET);
});

describe('commit MACs', () => {
	const { request, headers } = reference.commitMac;

	it('formats the same request', () => {
		expect(formatMacRequest(COMMIT_MAC_PROFILE, KEY_SHARE)).toBe(request);
	});

	it('creates the same headers', async () => {
		const params = parseMacRequest(request, COMMIT_MAC_PROFILE)!;

		expect(await createCommitMacHeaders(COMMIT, { ...params, secret: SECRET })).toEqual({ headers });
	});

	it('accepts the headers', async () => {
		await verifyCommit(COMMIT, { space: SPACE, repo: REPO, headers, keyShare: KEY_SHARE, secret: SECRET });
	});
});

describe('record MACs', () => {
	const { request, headers } = reference.recordMac;

	it('formats the same request', () => {
		expect(formatMacRequest(RECORD_MAC_PROFILE, KEY_SHARE)).toBe(request);
	});

	it('creates the same headers', async () => {
		const params = parseMacRequest(request, RECORD_MAC_PROFILE)!;
		const { cid } = await findRecord();

		expect(await createRecordMacHeaders(RECORD_URI, cid, { ...params, secret: SECRET })).toEqual({ headers });
	});

	it('accepts the headers', async () => {
		const { cid, value } = await findRecord();

		await verifyRecord(
			{ uri: RECORD_URI, cid: CID.toString(cid), value },
			{ uri: RECORD_URI, headers, keyShare: KEY_SHARE, secret: SECRET },
		);
	});
});

it('accepts a space credential', async () => {
	const { issuedAt, authorityKey, holderKey, audience, headers } = reference.credential;
	vi.useFakeTimers({ toFake: ['Date'], now: issuedAt * 1_000 });

	const verified = await verifySpaceCredential(headers, {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion
		audience: audience as Did,
		space: SPACE,
		getSigningKey: () => authorityKey,
	});

	expect(verified).toMatchObject({ space: SPACE, audience, keyId: holderKey });
});

describe('repo archives', () => {
	it('reads the archive', async () => {
		const { commit, records } = await readRepo();

		expect(commit).toEqual(COMMIT);
		expect(
			records.map(({ collection, rkey, cid }) => ({ collection, rkey, cid: CID.toString(cid) })),
		).toEqual(reference.repoArchive.records);
	});

	it('writes the same archive', async () => {
		const { records } = await readRepo();
		const { archive } = await writeSpaceRepoArchive({
			space: SPACE,
			repo: REPO,
			rev: COMMIT.rev,
			records: records.toReversed(),
		});

		expect(toBase64Pad(archive)).toBe(reference.repoArchive.archive);
	});
});

it('reads and writes the same meta archive', async () => {
	const meta = await readSpaceMeta(fromBase64Pad(reference.metaArchive));
	const writer = { repoRev: '3kbcq3p7ad42b', data: new Uint8Array(32).fill(1), spaceRev: '3kbcq3p7ad42b' };

	expect(meta).toEqual({
		space: SPACE,
		policy: { $type: 'com.example.policy', readAccess: 'members' },
		policyState: [
			{ key: 'com.example.member/did:example:alice', value: { $type: 'com.example.member', write: true } },
			{ key: 'com.example.member/did:example:bob', value: { $type: 'com.example.member', write: false } },
		],
		writers: [
			{ ...writer, did: REPO },
			{ ...writer, did: 'did:example:bob', repoRev: '3kbcq3p7ad42c', spaceRev: '3kbcq3p7ad42c' },
		],
	});
	expect(toBase64Pad(await writeSpaceMeta(meta))).toBe(reference.metaArchive);
});
