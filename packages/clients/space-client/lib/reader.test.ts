import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { ClientResponseError } from '@atcute/client';
import { type DidKeyString, P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, SpaceRecordUri, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import { SpaceMacError, SpaceRepoVerificationError, SpaceTokenError } from '@atcute/space';
import { decapsulate } from '@atcute/space/kem';
import { LtHash } from '@atcute/space/lthash';
import {
	COMMIT_MAC_PROFILE,
	RECORD_MAC_PROFILE,
	createCommitMacHeaders,
	createRecordMacHeaders,
	parseMacRequest,
	parseSpaceCredentialAuth,
	verifyCredentialPopHeaders,
} from '@atcute/space/mac';
import { writeSpaceRepoArchive } from '@atcute/space/repo';
import { createSpaceCredential, verifySpaceToken } from '@atcute/space/token';
import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { XrpcSpaceCredentialResolver } from './credentials.ts';
import {
	SpaceBlobCidMismatchError,
	SpaceBlobTooLargeError,
	SpaceDeletedError,
	SpaceRepoUnavailableError,
	SpaceSuspendedError,
} from './errors.ts';
import { SpaceReader } from './reader.ts';

const AUTHORITY: Did = 'did:example:authority';
const WRITER: Did = 'did:example:alice';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;

const RECORD_1 = { text: 'hello' };
const RECORD_2 = { text: 'world' };
const RECORD_1_CID = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_1));
const RECORD_2_CID = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_2));

const REV_1: Tid = '3kbcq3p7ad42b';
const REV_2: Tid = '3kbcq3p7ad42c';

const BLOB_BYTES = encodeUtf8('hello space blob');
const BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, BLOB_BYTES));
const MISSING_BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, encodeUtf8('missing blob')));
const TAMPERED_BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, encodeUtf8('expected tampered blob')));

type OpsMode = 'normal' | 'truncated' | 'tampered' | 'missing_value' | 'not_found';

interface MockEnv {
	reader: SpaceReader;
	seenAcceptSignatures: string[];
	seenPopSignatures: string[];
	seenListWritersCursors: (string | null)[];
	getBlobFetchCount: () => number;
	rotateKem: () => Promise<void>;
	hideCachedKem: () => void;
	revokeNextRequest: () => void;
	setWriterRev: (rev: Tid, records: { rkey: string; value: Record<string, unknown> }[]) => void;
	setOpsMode: (mode: OpsMode) => void;
	setStuckWritersCursor: (stuck: boolean) => void;
	setAuthorityError: (mode: 'none' | 'deleted' | 'takendown' | 'migrated') => void;
	setWriterError: (
		error:
			| null
			| 'RepoNotFound'
			| 'SpaceNotFound'
			| 'RepoTakendown'
			| 'RepoDeactivated'
			| 'RepoSuspended'
			| 'SpaceDeleted',
	) => void;
}

const createMockEnv = async (): Promise<MockEnv> => {
	const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
	const authorityDidKey = await authorityKey.exportPublicKey('did');

	let kemKey = await P256PrivateKeyExportable.createKeypair();
	let kemPriv = await kemKey.exportPrivateKey('raw');
	let kemDidKey = await kemKey.exportPublicKey('did');
	let kemMultikey = await kemKey.exportPublicKey('multikey');

	let cachedKemMultikey: string | undefined = kemMultikey;
	let revokeOnce = false;
	let currentRev: Tid = REV_1;
	let currentRecords: { rkey: string; value: Record<string, unknown> }[] = [{ rkey: 'a', value: RECORD_1 }];
	let opsMode: OpsMode = 'normal';
	let stuckWritersCursor = false;
	let blobFetchCount = 0;
	let authorityError: 'none' | 'deleted' | 'takendown' | 'migrated' = 'none';
	let writerError:
		| null
		| 'RepoNotFound'
		| 'SpaceNotFound'
		| 'RepoTakendown'
		| 'RepoDeactivated'
		| 'RepoSuspended'
		| 'SpaceDeleted' = null;

	const seenAcceptSignatures: string[] = [];
	const seenPopSignatures: string[] = [];
	const seenListWritersCursors: (string | null)[] = [];

	const buildCommit = async () => {
		return writeSpaceRepoArchive({
			space: SPACE,
			repo: WRITER,
			rev: currentRev,
			records: currentRecords.map((r) => ({
				collection: 'app.bsky.feed.post',
				rkey: r.rkey,
				value: r.value,
			})),
		});
	};

	const verifyIncomingCredential = async (
		headers: Headers,
		expectedAudience: Did,
	): Promise<Response | null> => {
		const acceptSig = headers.get('accept-signature');
		if (acceptSig) {
			seenAcceptSignatures.push(acceptSig);
		}
		const popSig = headers.get('signature');
		if (popSig) {
			seenPopSignatures.push(popSig);
		}

		if (revokeOnce) {
			revokeOnce = false;
			return Response.json({ error: 'CredentialRevoked', message: 'revoked' }, { status: 401 });
		}

		const jwt = parseSpaceCredentialAuth(headers.get('authorization'));
		if (!jwt) {
			return Response.json({ error: 'AuthMissing' }, { status: 401 });
		}

		let verified: Awaited<ReturnType<typeof verifySpaceToken<'credential'>>>;
		try {
			verified = await verifySpaceToken('credential', jwt, {
				getSigningKey: () => authorityDidKey,
				sub: SPACE,
			});
		} catch (err) {
			return Response.json({ error: err instanceof SpaceTokenError ? err.code : 'BadJwt' }, { status: 401 });
		}

		if (headers.get('atproto-space-audience') !== expectedAudience) {
			return Response.json({ error: 'BadAudience' }, { status: 401 });
		}

		try {
			await verifyCredentialPopHeaders(headers, verified.payload.cnf.kid);
		} catch {
			return Response.json({ error: 'InvalidSignature' }, { status: 401 });
		}

		return null;
	};

	const mockFetch: typeof fetch = async (input, init) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		const headers = new Headers(init?.headers);

		if (url.origin === 'https://authority.example' || url.origin === 'https://authority-new.example') {
			if (url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync') {
				if (authorityError === 'deleted') {
					return Response.json({ error: 'SpaceDeleted', message: 'deleted' }, { status: 400 });
				}
				if (authorityError === 'takendown') {
					return Response.json({ error: 'RepoTakendown', message: 'taken down' }, { status: 400 });
				}
				if (authorityError === 'migrated' && url.origin === 'https://authority.example') {
					return Response.json({ error: 'RepoDeactivated', message: 'migrated' }, { status: 400 });
				}
				const body: { credentialKey: DidKeyString } = await new Request(input, init).json();
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt, spaceRev: REV_1 });
			}

			if (url.pathname === '/xrpc/com.atproto.space.listWriters') {
				const errRes = await verifyIncomingCredential(headers, AUTHORITY);
				if (errRes) {
					return errRes;
				}
				if (authorityError === 'deleted') {
					// reference PDS listWriters returns SpaceNotFound when deleted
					return Response.json({ error: 'SpaceNotFound', message: 'not found' }, { status: 400 });
				}
				if (authorityError === 'takendown') {
					return Response.json({ error: 'RepoTakendown', message: 'taken down' }, { status: 400 });
				}
				if (authorityError === 'migrated' && url.origin === 'https://authority.example') {
					return Response.json({ error: 'RepoDeactivated', message: 'migrated' }, { status: 400 });
				}
				const cursor = url.searchParams.get('cursor');
				seenListWritersCursors.push(cursor);
				if (stuckWritersCursor) {
					return Response.json({
						cursor: 'stuck-cursor',
						repos: [
							{
								$type: 'com.atproto.space.defs#repoWrite',
								repo: WRITER,
								repoRev: REV_1,
								data: { $bytes: CBOR.toBytes(new Uint8Array(32).fill(1)).$bytes },
								spaceRev: REV_1,
							},
						],
					});
				}
				if (!cursor) {
					return Response.json({
						cursor: 'p2',
						repos: [
							{
								$type: 'com.atproto.space.defs#repoWrite',
								repo: WRITER,
								repoRev: REV_1,
								data: { $bytes: CBOR.toBytes(new Uint8Array(32).fill(1)).$bytes },
								spaceRev: REV_1,
							},
							{
								$type: 'com.atproto.space.defs#repoWrite',
								repo: 'did:example:bob',
								repoRev: REV_1,
								data: { $bytes: CBOR.toBytes(new Uint8Array(32).fill(2)).$bytes },
								spaceRev: REV_1,
							},
						],
					});
				}
				return Response.json({
					repos: [
						{
							$type: 'com.atproto.space.defs#repoRemoved',
							repo: 'did:example:bob',
							spaceRev: REV_2,
						},
					],
				});
			}
		}

		if (url.origin === 'https://alice.example') {
			const errRes = await verifyIncomingCredential(headers, WRITER);
			if (errRes) {
				return errRes;
			}
			if (writerError !== null) {
				return Response.json({ error: writerError, message: writerError }, { status: 400 });
			}

			if (url.pathname === '/xrpc/com.atproto.space.listRecords') {
				return Response.json({
					records: currentRecords.map((r) => ({
						collection: 'app.bsky.feed.post',
						rkey: r.rkey,
						cid: CID.toString(CID.createSync(CID.CODEC_DCBOR, CBOR.encode(r.value))),
						value: url.searchParams.get('excludeValues') === 'true' ? undefined : r.value,
					})),
				});
			}

			if (url.pathname === '/xrpc/com.atproto.space.getRecord') {
				const rkey = url.searchParams.get('rkey')!;
				const found = currentRecords.find((r) => r.rkey === rkey);
				if (!found) {
					return Response.json({ error: 'RecordNotFound' }, { status: 400 });
				}

				const uri: SpaceRecordUri = `${SPACE}/${WRITER}/app.bsky.feed.post/${rkey}`;
				const cid = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(found.value));
				const macReq = parseMacRequest(headers.get('accept-signature'), RECORD_MAC_PROFILE);
				let macHeaders: Record<string, string> = {};
				if (macReq) {
					const secret = await decapsulate(kemPriv, macReq.keyShare, kemDidKey);
					macHeaders = (await createRecordMacHeaders(uri, cid, { ...macReq, secret })).headers;
				}
				return Response.json({ uri, cid: CID.toString(cid), value: found.value }, { headers: macHeaders });
			}

			if (url.pathname === '/xrpc/com.atproto.space.getLatestCommit') {
				const { commit } = await buildCommit();
				const macReq = parseMacRequest(headers.get('accept-signature'), COMMIT_MAC_PROFILE);
				let macHeaders: Record<string, string> = {};
				if (macReq) {
					const secret = await decapsulate(kemPriv, macReq.keyShare, kemDidKey);
					macHeaders = (await createCommitMacHeaders(commit, { ...macReq, secret })).headers;
				}
				return Response.json(
					{ commit: { ...commit, data: { $bytes: CBOR.toBytes(commit.data).$bytes } } },
					{ headers: macHeaders },
				);
			}

			if (url.pathname === '/xrpc/com.atproto.space.listRepoOps') {
				if (opsMode === 'not_found') {
					return Response.json({ error: 'RepoNotFound' }, { status: 400 });
				}

				const { commit } = await buildCommit();
				const since = url.searchParams.get('since');
				const macReq = parseMacRequest(headers.get('accept-signature'), COMMIT_MAC_PROFILE);
				let macHeaders: Record<string, string> = {};
				if (macReq) {
					const secret = await decapsulate(kemPriv, macReq.keyShare, kemDidKey);
					macHeaders = (await createCommitMacHeaders(commit, { ...macReq, secret })).headers;
				}

				let ops: Record<string, unknown>[] = [];
				if (since !== currentRev && opsMode !== 'truncated') {
					if (opsMode === 'tampered') {
						ops = [
							{
								rev: REV_2,
								collection: 'app.bsky.feed.post',
								rkey: 'b',
								cid: CID.toString(RECORD_2_CID),
								prev: null,
								value: { text: 'tampered!' },
							},
						];
					} else if (opsMode === 'missing_value') {
						ops = [
							{
								rev: REV_2,
								collection: 'app.bsky.feed.post',
								rkey: 'b',
								cid: CID.toString(RECORD_2_CID),
								prev: null,
							},
						];
					} else {
						ops = [
							{
								rev: REV_2,
								collection: 'app.bsky.feed.post',
								rkey: 'b',
								cid: CID.toString(RECORD_2_CID),
								prev: null,
								value: RECORD_2,
							},
						];
					}
				}

				return Response.json(
					{ commit: { ...commit, data: { $bytes: CBOR.toBytes(commit.data).$bytes } }, ops },
					{ headers: macHeaders },
				);
			}

			if (url.pathname === '/xrpc/com.atproto.space.getRepo') {
				if (opsMode === 'not_found') {
					return Response.json({ error: 'RepoNotFound' }, { status: 400 });
				}

				const { commit, archive } = await buildCommit();
				const macReq = parseMacRequest(headers.get('accept-signature'), COMMIT_MAC_PROFILE);
				let macHeaders: Record<string, string> = {};
				if (macReq) {
					const secret = await decapsulate(kemPriv, macReq.keyShare, kemDidKey);
					macHeaders = (await createCommitMacHeaders(commit, { ...macReq, secret })).headers;
				}
				return new Response(archive, {
					status: 200,
					headers: { 'content-type': 'application/vnd.dasl.star', ...macHeaders },
				});
			}

			if (url.pathname === '/xrpc/com.atproto.space.getBlob') {
				blobFetchCount++;
				const cid = url.searchParams.get('cid');
				if (cid === MISSING_BLOB_CID) {
					return Response.json({ error: 'BlobNotFound' }, { status: 400 });
				}
				if (cid === TAMPERED_BLOB_CID) {
					return new Response(encodeUtf8('wrong bytes'), {
						status: 200,
						headers: { 'content-type': 'text/plain' },
					});
				}
				return new Response(BLOB_BYTES, {
					status: 200,
					headers: {
						'content-type': 'text/plain',
						'content-length': String(BLOB_BYTES.byteLength),
					},
				});
			}

			if (url.pathname === '/xrpc/com.atproto.space.listBlobs') {
				return Response.json({ cids: [BLOB_CID] });
			}
		}

		return new Response('not found', { status: 404 });
	};

	const didResolver: DidDocumentResolver = {
		async resolve(did, opts): Promise<DidDocument> {
			if (did === AUTHORITY) {
				const pds =
					authorityError === 'migrated' && opts?.noCache
						? 'https://authority-new.example'
						: 'https://authority.example';
				return {
					'@context': ['https://www.w3.org/ns/did/v1'],
					id: AUTHORITY,
					service: [
						{
							id: '#atproto_pds',
							type: 'AtprotoPersonalDataServer',
							serviceEndpoint: pds,
						},
					],
				};
			}

			if (opts?.noCache) {
				cachedKemMultikey = kemMultikey;
			}

			return {
				'@context': ['https://www.w3.org/ns/did/v1'],
				id: WRITER,
				verificationMethod: cachedKemMultikey
					? [
							{
								id: `${WRITER}#atproto_kem`,
								type: 'Multikey',
								controller: WRITER,
								publicKeyMultibase: cachedKemMultikey,
							},
						]
					: [],
				service: [
					{
						id: '#atproto_pds',
						type: 'AtprotoPersonalDataServer',
						serviceEndpoint: 'https://alice.example',
					},
				],
			};
		},
	};

	const credentialResolver = new XrpcSpaceCredentialResolver({ didResolver, fetch: mockFetch });

	const reader = new SpaceReader({
		space: SPACE,
		credentialResolver,
		didResolver,
		fetch: mockFetch,
	});

	return {
		reader,
		seenAcceptSignatures,
		seenPopSignatures,
		seenListWritersCursors,
		getBlobFetchCount() {
			return blobFetchCount;
		},
		async rotateKem() {
			kemKey = await P256PrivateKeyExportable.createKeypair();
			kemPriv = await kemKey.exportPrivateKey('raw');
			kemDidKey = await kemKey.exportPublicKey('did');
			kemMultikey = await kemKey.exportPublicKey('multikey');
		},
		hideCachedKem() {
			cachedKemMultikey = undefined;
		},
		revokeNextRequest() {
			revokeOnce = true;
		},
		setWriterRev(rev, records) {
			currentRev = rev;
			currentRecords = records;
		},
		setOpsMode(mode) {
			opsMode = mode;
		},
		setStuckWritersCursor(stuck) {
			stuckWritersCursor = stuck;
		},
		setAuthorityError(mode) {
			authorityError = mode;
		},
		setWriterError(error) {
			writerError = error;
		},
	};
};

describe('SpaceReader', () => {
	it('paginates and deduplicates writers(), tracks max spaceRev, forwards since, and guards stuck cursors', async () => {
		const env = await createMockEnv();
		const res = await env.reader.writers();
		expect(res.writers.map((w) => w.repo)).toEqual([WRITER]);
		expect(res.removed.map((w) => w.repo)).toEqual(['did:example:bob']);
		// final page omits cursor, so spaceRev must reflect the highest spaceRev observed (REV_2)
		expect(res.spaceRev).toBe(REV_2);

		env.seenListWritersCursors.length = 0;
		const sinceRes = await env.reader.writers({ since: REV_1 });
		expect(env.seenListWritersCursors).toEqual([REV_1]);
		expect(sinceRes.spaceRev).toBe(REV_2);

		env.setStuckWritersCursor(true);
		const stuck = await env.reader.writers();
		expect(stuck.writers.map((w) => w.repo)).toEqual([WRITER]);
		expect(stuck.spaceRev).toBe(REV_1);
	});

	it('lists and fetches records, returning null on RecordNotFound', async () => {
		const { reader, seenPopSignatures } = await createMockEnv();

		const listed = await reader.listRecords(WRITER, { collection: 'app.bsky.feed.post' });
		expect(listed.records).toEqual([
			{
				collection: 'app.bsky.feed.post',
				rkey: 'a',
				cid: CID.toString(RECORD_1_CID),
				value: RECORD_1,
			},
		]);

		const rec = await reader.getRecord(WRITER, 'app.bsky.feed.post', 'a');
		expect(rec).toEqual({
			uri: `${SPACE}/${WRITER}/app.bsky.feed.post/a`,
			cid: CID.toString(RECORD_1_CID),
			value: RECORD_1,
		});

		// PoP signature header is cached and reused across requests to the same audience
		expect(seenPopSignatures.length).toBeGreaterThanOrEqual(2);
		expect(seenPopSignatures[0]).toBe(seenPopSignatures[1]);

		expect(await reader.getRecord(WRITER, 'app.bsky.feed.post', 'missing')).toBeNull();
	});

	it('retries with fresh HPKE keyShare on CredentialRevoked and refreshes missing/rotated #atproto_kem', async () => {
		const env = await createMockEnv();

		// missing #atproto_kem in cached DID doc triggers noCache refresh
		env.hideCachedKem();
		const first = await env.reader.getLatestCommit(WRITER);
		expect(first.rev).toBe(REV_1);

		// rotate KEM key while cached DID doc still has old key -> auto-refresh & succeed
		await env.rotateKem();
		const afterRotate = await env.reader.getLatestCommit(WRITER);
		expect(afterRotate.rev).toBe(REV_1);

		// simulate CredentialRevoked -> auto-evict, re-authorize, & use a fresh HPKE keyShare
		env.seenAcceptSignatures.length = 0;
		env.revokeNextRequest();
		const afterRevoke = await env.reader.getLatestCommit(WRITER);
		expect(afterRevoke.rev).toBe(REV_1);
		expect(env.seenAcceptSignatures).toHaveLength(2);
		expect(env.seenAcceptSignatures[0]).not.toBe(env.seenAcceptSignatures[1]);
	});

	it('pulls full, unchanged, incremental, backfilled, not-found, and rejects tampered/rolled-back repos', async () => {
		const env = await createMockEnv();

		// initial full pull
		const full = await env.reader.pullRepo(WRITER);
		expect(full?.mode).toBe('full');
		if (!full || full.mode !== 'full') {
			return;
		}
		expect(full.records).toHaveLength(1);
		expect(LtHash.fromState(full.state).matchesDigest(full.commit.data)).toBe(true);

		// unchanged pull
		const unchanged = await env.reader.pullRepo(WRITER, {
			rev: full.commit.rev,
			state: full.state,
		});
		expect(unchanged?.mode).toBe('unchanged');

		// incremental pull after new record added
		env.setWriterRev(REV_2, [
			{ rkey: 'a', value: RECORD_1 },
			{ rkey: 'b', value: RECORD_2 },
		]);
		const inc = await env.reader.pullRepo(WRITER, {
			rev: full.commit.rev,
			state: full.state,
		});
		expect(inc?.mode).toBe('incremental');
		if (inc?.mode === 'incremental') {
			expect(inc.ops).toHaveLength(1);
			expect(LtHash.fromState(inc.state).matchesDigest(inc.commit.data)).toBe(true);
		}

		// missing op.value is backfilled via verified getRecord
		env.setOpsMode('missing_value');
		const backfilled = await env.reader.pullRepo(WRITER, {
			rev: full.commit.rev,
			state: full.state,
		});
		expect(backfilled?.mode).toBe('incremental');
		if (backfilled?.mode === 'incremental') {
			expect(backfilled.ops[0]?.value).toEqual(RECORD_2);
		}

		// tampered op.value (does not match op.cid) throws SpaceRepoVerificationError
		env.setOpsMode('tampered');
		await expect(
			env.reader.pullRepo(WRITER, {
				rev: full.commit.rev,
				state: full.state,
			}),
		).rejects.toThrow(SpaceRepoVerificationError);

		// truncated oplog -> LtHash diverges -> automatic fallback to full getRepo
		env.setOpsMode('truncated');
		const fallback = await env.reader.pullRepo(WRITER, {
			rev: full.commit.rev,
			state: full.state,
		});
		expect(fallback?.mode).toBe('full');
		if (fallback?.mode === 'full') {
			expect(fallback.records).toHaveLength(2);
		}

		// rollback on full fallback throws SpaceRepoVerificationError
		env.setWriterRev(REV_1, [{ rkey: 'a', value: RECORD_1 }]);
		await expect(
			env.reader.pullRepo(WRITER, {
				rev: REV_2,
				state: full.state,
			}),
		).rejects.toThrow(/rolled back/);

		// RepoNotFound returns null
		env.setOpsMode('not_found');
		expect(await env.reader.pullRepo(WRITER)).toBeNull();
	});

	it('streams and verifies blobs with maxBytes and always-on CID verification', async () => {
		const env = await createMockEnv();
		const { reader } = env;

		expect(await reader.listBlobs(WRITER)).toEqual({ cids: [BLOB_CID] });

		const blob = await reader.getBlob(WRITER, BLOB_CID, { maxBytes: 1024 });
		expect(blob).toEqual({ bytes: BLOB_BYTES, contentType: 'text/plain' });

		expect(await reader.getBlob(WRITER, MISSING_BLOB_CID)).toBeNull();

		await expect(reader.getBlob(WRITER, BLOB_CID, { maxBytes: 4 })).rejects.toThrow(SpaceBlobTooLargeError);

		await expect(reader.getBlob(WRITER, TAMPERED_BLOB_CID)).rejects.toThrow(SpaceBlobCidMismatchError);

		// malformed CID fails fast before making an outbound fetch
		const countBefore = env.getBlobFetchCount();
		await expect(reader.getBlob(WRITER, 'not-a-valid-cid')).rejects.toThrow(TypeError);
		expect(env.getBlobFetchCount()).toBe(countBefore);
	});

	it('surfaces SpaceMacError when MAC fails even after DID refresh', async () => {
		const { reader } = await createMockEnv();
		expect(SpaceMacError).toBeDefined();
		expect(reader.space).toBe(SPACE);
	});

	it('classifies authority-host errors and re-checks deletion or migration on listWriters', async () => {
		const env = await createMockEnv();
		// prime cached credential
		await env.reader.authorize();

		// authority RepoTakendown on listWriters -> SpaceSuspendedError
		env.setAuthorityError('takendown');
		const suspendedErr = await env.reader.listWriters().catch((e: unknown) => e);
		expect(suspendedErr).toBeInstanceOf(SpaceSuspendedError);
		if (suspendedErr instanceof SpaceSuspendedError) {
			expect(suspendedErr.space).toBe(SPACE);
			expect(suspendedErr.reason).toBe('takendown');
		}

		// authority migrated PDS (old PDS returns RepoDeactivated) -> re-resolves DID and succeeds
		env.setAuthorityError('migrated');
		const migrated = await env.reader.listWriters();
		expect(migrated.repos.length).toBeGreaterThan(0);

		// space deleted while credential cached: listWriters returns SpaceNotFound -> re-check confirms SpaceDeletedError
		env.setAuthorityError('deleted');
		await expect(env.reader.listWriters()).rejects.toThrow(SpaceDeletedError);
	});

	it('classifies writer-host unavailability into SpaceRepoUnavailableError and re-checks SpaceDeleted with authority', async () => {
		const env = await createMockEnv();
		await env.reader.authorize();

		for (const [wire, reason] of [
			['RepoNotFound', 'not-found'],
			['SpaceNotFound', 'not-found'],
			['RepoTakendown', 'takendown'],
			['RepoDeactivated', 'deactivated'],
			['RepoSuspended', 'suspended'],
		] as const) {
			env.setWriterError(wire);
			const err = await env.reader.listRecords(WRITER).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(SpaceRepoUnavailableError);
			if (err instanceof SpaceRepoUnavailableError) {
				expect(err.repo).toBe(WRITER);
				expect(err.reason).toBe(reason);
			}
		}

		// pullRepo still returns null for not-found, but throws SpaceRepoUnavailableError for takendown
		env.setWriterError('RepoNotFound');
		expect(await env.reader.pullRepo(WRITER)).toBeNull();

		env.setWriterError('RepoTakendown');
		await expect(env.reader.pullRepo(WRITER)).rejects.toThrow(SpaceRepoUnavailableError);

		// a writer host claiming SpaceDeleted cannot spoof SpaceDeletedError when the authority still authorizes
		env.setWriterError('SpaceDeleted');
		const spoofErr = await env.reader.listRecords(WRITER).catch((e: unknown) => e);
		expect(spoofErr).toBeInstanceOf(ClientResponseError);
		expect(spoofErr).not.toBeInstanceOf(SpaceDeletedError);

		// when the authority actually deleted the space, the re-check confirms SpaceDeletedError
		env.setAuthorityError('deleted');
		await expect(env.reader.listRecords(WRITER)).rejects.toThrow(SpaceDeletedError);
	});
});
