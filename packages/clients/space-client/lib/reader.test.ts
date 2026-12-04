import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { ClientResponseError } from '@atcute/client';
import { type DidKeyString, P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, SpaceRecordUri, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import { SpaceMacError, SpaceRepoVerificationError, SpaceTokenError } from '@atcute/space';
import { SPACE_REMOVAL_RETENTION_MS, type SpaceCheckpoint } from '@atcute/space/checkpoint';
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

import { describe, expect, it, vi } from 'vitest';

import { XrpcSpaceCredentialResolver } from './credentials.ts';
import {
	FailedSpaceCredentialResolutionError,
	SpaceBlobCidMismatchError,
	SpaceBlobTooLargeError,
	SpaceDelegationError,
	SpaceDeletedError,
	SpaceHostResolutionError,
	SpaceRepoUnavailableError,
	SpaceSuspendedError,
	SpaceTokenRejectedError,
} from './errors.ts';
import { SpaceReader, type SpaceRepoHead, type SpaceWriterOutcome } from './reader.ts';

const AUTHORITY: Did = 'did:example:authority';
const WRITER: Did = 'did:example:alice';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;

const RECORD_1 = { text: 'hello' };
const RECORD_2 = { text: 'world' };
const RECORD_3 = { text: 'updated' };
const RECORD_1_CID = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_1));
const RECORD_2_CID = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_2));
const RECORD_3_CID = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(RECORD_3));

const REV_1: Tid = '3kbcq3p7ad42b';
const REV_2: Tid = '3kbcq3p7ad42c';
const REV_3: Tid = '3kbcq3p7ad42d';

const BLOB_BYTES = encodeUtf8('hello space blob');
const BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, BLOB_BYTES));
const MISSING_BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, encodeUtf8('missing blob')));
const TAMPERED_BLOB_CID = CID.toString(CID.createSync(CID.CODEC_RAW, encodeUtf8('expected tampered blob')));

type OpsMode =
	| 'normal'
	| 'truncated'
	| 'tampered'
	| 'missing_value'
	| 'not_found'
	| 'invalid_cursor'
	| 'full_recovery'
	| 'rev_not_found'
	| 'corrupt_mac'
	| 'stuck_cursor'
	| 'custom';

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
	setCustomOps: (ops: Record<string, unknown>[]) => void;
	setStuckWritersCursor: (stuck: boolean) => void;
	setCorruptMac: (corrupt: boolean) => void;
	setAuthorityError: (mode: 'none' | 'deleted' | 'takendown' | 'migrated') => void;
	setWriterError: (
		error:
			| null
			| 'RepoNotFound'
			| 'SpaceNotFound'
			| 'RepoTakendown'
			| 'RepoDeactivated'
			| 'RepoSuspended'
			| 'SpaceDeleted'
			| 'InvalidCredential',
	) => void;
	getAuthorizeCount: () => number;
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
	let customOps: Record<string, unknown>[] = [];
	let stuckWritersCursor = false;
	let corruptMac = false;
	let blobFetchCount = 0;
	let authorizeCount = 0;
	let authorityError: 'none' | 'deleted' | 'takendown' | 'migrated' = 'none';
	let writerError:
		| null
		| 'RepoNotFound'
		| 'SpaceNotFound'
		| 'RepoTakendown'
		| 'RepoDeactivated'
		| 'RepoSuspended'
		| 'SpaceDeleted'
		| 'InvalidCredential' = null;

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
				authorizeCount++;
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
				if (cursor === REV_2) {
					return Response.json({ repos: [] });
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
					if (corruptMac) {
						secret[0] = (secret[0]! ^ 0xff) & 0xff;
					}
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
				if (opsMode === 'invalid_cursor') {
					return Response.json({ error: 'InvalidCursor', message: 'compacted' }, { status: 400 });
				}
				if (opsMode === 'full_recovery') {
					return Response.json(
						{ error: 'full_repo_recovery_required', message: 'oplog evicted' },
						{ status: 409 },
					);
				}
				if (opsMode === 'rev_not_found') {
					return Response.json({ error: 'RevNotFound', message: 'since ahead of head' }, { status: 400 });
				}

				const { commit } = await buildCommit();
				const since = url.searchParams.get('since');
				const macReq = parseMacRequest(headers.get('accept-signature'), COMMIT_MAC_PROFILE);
				let macHeaders: Record<string, string> = {};
				if (macReq) {
					const secret = await decapsulate(kemPriv, macReq.keyShare, kemDidKey);
					if (corruptMac || opsMode === 'corrupt_mac') {
						secret[0] = (secret[0]! ^ 0xff) & 0xff;
					}
					macHeaders = (await createCommitMacHeaders(commit, { ...macReq, secret })).headers;
				}

				let ops: Record<string, unknown>[] = [];
				let nextCursor: string | undefined;
				if (opsMode === 'custom') {
					ops = customOps;
				} else if (opsMode === 'stuck_cursor') {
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
					nextCursor = 'stuck';
				} else if (since !== currentRev && opsMode !== 'truncated') {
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
					{
						commit: { ...commit, data: { $bytes: CBOR.toBytes(commit.data).$bytes } },
						ops,
						...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
					},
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
					if (corruptMac) {
						secret[0] = (secret[0]! ^ 0xff) & 0xff;
					}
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
		getAuthorizeCount() {
			return authorizeCount;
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
		setCustomOps(ops) {
			opsMode = 'custom';
			customOps = ops;
		},
		setStuckWritersCursor(stuck) {
			stuckWritersCursor = stuck;
		},
		setCorruptMac(corrupt) {
			corruptMac = corrupt;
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
	it('paginates and deduplicates getWriterSet(), advances checkpoints, enforces retention, and guards stuck cursors', async () => {
		const env = await createMockEnv();
		const res = await env.reader.getWriterSet();
		expect(res.complete).toBe(true);
		expect(res.writers.map((w) => w.repo)).toEqual([WRITER]);
		expect(res.removed.map((w) => w.repo)).toEqual(['did:example:bob']);
		// final page omits cursor, so checkpoint.spaceRev must reflect the highest spaceRev observed (REV_2)
		expect(res.checkpoint.spaceRev).toBe(REV_2);
		expect(typeof res.checkpoint.seenAt).toBe('number');

		// fresh checkpoint resumes incrementally from its spaceRev
		env.seenListWritersCursors.length = 0;
		const sinceRes = await env.reader.getWriterSet({
			checkpoint: { spaceRev: REV_1, seenAt: Date.now() },
		});
		expect(sinceRes.complete).toBe(false);
		expect(env.seenListWritersCursors).toEqual([REV_1]);
		expect(sinceRes.checkpoint.spaceRev).toBe(REV_2);

		// empty incremental response keeps spaceRev and refreshes seenAt
		env.seenListWritersCursors.length = 0;
		const earlier = Date.now() - 60_000;
		const emptyRes = await env.reader.getWriterSet({
			checkpoint: { spaceRev: REV_2, seenAt: earlier },
		});
		expect(emptyRes.complete).toBe(false);
		expect(emptyRes.writers).toEqual([]);
		expect(emptyRes.removed).toEqual([]);
		expect(env.seenListWritersCursors).toEqual([REV_2]);
		expect(emptyRes.checkpoint.spaceRev).toBe(REV_2);
		expect(emptyRes.checkpoint.seenAt).toBeGreaterThan(earlier);

		// checkpoint older than removal retention falls back to a full listing; if the latest revision was
		// garbage collected on the host, checkpoint keeps the higher spaceRev while refreshing seenAt
		env.seenListWritersCursors.length = 0;
		const staleSeenAt = Date.now() - SPACE_REMOVAL_RETENTION_MS - 1_000;
		const expiredRes = await env.reader.getWriterSet({
			checkpoint: { spaceRev: REV_3, seenAt: staleSeenAt },
		});
		expect(expiredRes.complete).toBe(true);
		expect(env.seenListWritersCursors).toEqual([null, 'p2']);
		expect(expiredRes.checkpoint.spaceRev).toBe(REV_3);
		expect(expiredRes.checkpoint.seenAt).toBeGreaterThan(staleSeenAt);

		// custom retentionWindow override triggers full listing
		env.seenListWritersCursors.length = 0;
		const customRetentionRes = await env.reader.getWriterSet({
			checkpoint: { spaceRev: REV_1, seenAt: Date.now() - 10_000 },
			retentionWindow: 5_000,
		});
		expect(customRetentionRes.complete).toBe(true);
		expect(env.seenListWritersCursors).toEqual([null, 'p2']);

		env.setStuckWritersCursor(true);
		const stuck = await env.reader.getWriterSet();
		expect(stuck.complete).toBe(true);
		expect(stuck.writers.map((w) => w.repo)).toEqual([WRITER]);
		expect(stuck.checkpoint.spaceRev).toBe(REV_1);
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

	it('syncs snapshot, unchanged, collapsed changes, empty, fallbacks, lookup guard, and rejects rollback', async () => {
		const env = await createMockEnv();

		// initial full snapshot
		const snapshot = await env.reader.syncRepo(WRITER);
		expect(snapshot.type).toBe('snapshot');
		if (snapshot.type !== 'snapshot') {
			return;
		}
		expect(snapshot.records).toHaveLength(1);
		expect(LtHash.fromState(snapshot.state).matchesDigest(snapshot.commit.data)).toBe(true);

		const head = { rev: snapshot.commit.rev, state: snapshot.state };

		// invalid head state fails fast with TypeError
		await expect(
			env.reader.syncRepo(WRITER, { head: { rev: REV_1, state: new Uint8Array(10) } }),
		).rejects.toThrow(TypeError);

		// unchanged sync (same rev, 0 ops)
		const unchanged = await env.reader.syncRepo(WRITER, { head });
		expect(unchanged.type).toBe('unchanged');

		// rev bumped with 0 ops and identical LtHash (e.g. account migration) returns changes: []
		env.setWriterRev(REV_2, [{ rkey: 'a', value: RECORD_1 }]);
		env.setCustomOps([]);
		const migrated = await env.reader.syncRepo(WRITER, { head });
		expect(migrated.type).toBe('changes');
		if (migrated.type === 'changes') {
			expect(migrated.commit.rev).toBe(REV_2);
			expect(migrated.changes).toEqual([]);
		}

		// incremental sync with collapsed changes:
		// - b: create (value omitted) -> update (value present) => single put with prev: null
		// - a: update -> delete => single delete with prev: RECORD_1_CID
		// - c: create -> delete => cancelled out (omitted)
		env.setWriterRev(REV_3, [{ rkey: 'b', value: RECORD_3 }]);
		env.setCustomOps([
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'b',
				cid: CID.toString(RECORD_2_CID),
				prev: null,
			},
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'c',
				cid: CID.toString(RECORD_2_CID),
				prev: null,
			},
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'a',
				cid: CID.toString(RECORD_2_CID),
				prev: CID.toString(RECORD_1_CID),
			},
			{
				rev: REV_3,
				collection: 'app.bsky.feed.post',
				rkey: 'b',
				cid: CID.toString(RECORD_3_CID),
				prev: CID.toString(RECORD_2_CID),
				value: RECORD_3,
			},
			{
				rev: REV_3,
				collection: 'app.bsky.feed.post',
				rkey: 'c',
				cid: null,
				prev: CID.toString(RECORD_2_CID),
			},
			{
				rev: REV_3,
				collection: 'app.bsky.feed.post',
				rkey: 'a',
				cid: null,
				prev: CID.toString(RECORD_2_CID),
			},
		]);

		const collapsed = await env.reader.syncRepo(WRITER, {
			head,
			lookup: (_col, rkey) => (rkey === 'a' ? RECORD_1_CID : null),
		});
		expect(collapsed.type).toBe('changes');
		if (collapsed.type === 'changes') {
			expect(LtHash.fromState(collapsed.state).matchesDigest(collapsed.commit.data)).toBe(true);
			expect(collapsed.changes).toEqual([
				{
					type: 'put',
					collection: 'app.bsky.feed.post',
					rkey: 'b',
					cid: CID.toString(RECORD_3_CID),
					prev: null,
					value: RECORD_3,
				},
				{
					type: 'delete',
					collection: 'app.bsky.feed.post',
					rkey: 'a',
					prev: CID.toString(RECORD_1_CID),
				},
			]);
		}

		// mismatched lookup guard (local drift) falls back to full snapshot
		const driftFallback = await env.reader.syncRepo(WRITER, {
			head,
			lookup: () => CID.toString(RECORD_2_CID),
		});
		expect(driftFallback.type).toBe('snapshot');
		if (driftFallback.type === 'snapshot') {
			expect(driftFallback.records).toHaveLength(1);
			expect(driftFallback.records[0]?.rkey).toBe('b');
		}

		// delete -> recreate with same CID cancels out (no net change)
		env.setWriterRev(REV_2, [{ rkey: 'a', value: RECORD_1 }]);
		env.setCustomOps([
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'a',
				cid: null,
				prev: CID.toString(RECORD_1_CID),
			},
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'a',
				cid: CID.toString(RECORD_1_CID),
				prev: null,
				value: RECORD_1,
			},
		]);
		const reverted = await env.reader.syncRepo(WRITER, { head });
		expect(reverted.type).toBe('changes');
		if (reverted.type === 'changes') {
			expect(reverted.changes).toEqual([]);
		}

		// broken intra-window prev chain falls back to snapshot
		env.setWriterRev(REV_2, [
			{ rkey: 'a', value: RECORD_1 },
			{ rkey: 'b', value: RECORD_2 },
		]);
		env.setCustomOps([
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'b',
				cid: CID.toString(RECORD_3_CID),
				prev: null,
			},
			{
				rev: REV_2,
				collection: 'app.bsky.feed.post',
				rkey: 'b',
				cid: CID.toString(RECORD_2_CID),
				prev: CID.toString(RECORD_1_CID),
				value: RECORD_2,
			},
		]);
		const brokenChainFallback = await env.reader.syncRepo(WRITER, { head });
		expect(brokenChainFallback.type).toBe('snapshot');

		// out-of-order op rev falls back to snapshot
		env.setCustomOps([
			{
				rev: REV_1,
				collection: 'app.bsky.feed.post',
				rkey: 'b',
				cid: CID.toString(RECORD_2_CID),
				prev: null,
				value: RECORD_2,
			},
		]);
		const outOfOrderFallback = await env.reader.syncRepo(WRITER, { head });
		expect(outOfOrderFallback.type).toBe('snapshot');

		// missing value on surviving put falls back to full snapshot
		env.setOpsMode('missing_value');
		const missingValueFallback = await env.reader.syncRepo(WRITER, { head });
		expect(missingValueFallback.type).toBe('snapshot');
		if (missingValueFallback.type === 'snapshot') {
			expect(missingValueFallback.records).toHaveLength(2);
		}

		// tampered op.value (CID mismatch) falls back to full snapshot instead of throwing
		env.setOpsMode('tampered');
		const tamperedFallback = await env.reader.syncRepo(WRITER, { head });
		expect(tamperedFallback.type).toBe('snapshot');
		if (tamperedFallback.type === 'snapshot') {
			expect(tamperedFallback.records).toHaveLength(2);
		}

		// truncated oplog -> LtHash diverges -> automatic fallback to snapshot
		env.setOpsMode('truncated');
		const truncatedFallback = await env.reader.syncRepo(WRITER, { head });
		expect(truncatedFallback.type).toBe('snapshot');
		if (truncatedFallback.type === 'snapshot') {
			expect(truncatedFallback.records).toHaveLength(2);
		}

		// InvalidCursor during listRepoOps falls back to snapshot
		env.setOpsMode('invalid_cursor');
		const invalidCursorFallback = await env.reader.syncRepo(WRITER, { head });
		expect(invalidCursorFallback.type).toBe('snapshot');

		// full_repo_recovery_required (409) and RevNotFound (400) fall back to snapshot
		env.setOpsMode('full_recovery');
		const fullRecoveryFallback = await env.reader.syncRepo(WRITER, { head });
		expect(fullRecoveryFallback.type).toBe('snapshot');

		env.setOpsMode('rev_not_found');
		const revNotFoundFallback = await env.reader.syncRepo(WRITER, { head });
		expect(revNotFoundFallback.type).toBe('snapshot');

		// SpaceMacError on listRepoOps falls back to snapshot, which still verifies its own commit MAC
		env.setOpsMode('corrupt_mac');
		const macFallback = await env.reader.syncRepo(WRITER, { head });
		expect(macFallback.type).toBe('snapshot');

		env.setCorruptMac(true);
		await expect(env.reader.syncRepo(WRITER, { head })).rejects.toThrow(SpaceMacError);
		env.setCorruptMac(false);

		// stuck cursor during listRepoOps falls back to snapshot
		env.setOpsMode('stuck_cursor');
		const stuckCursorFallback = await env.reader.syncRepo(WRITER, { head });
		expect(stuckCursorFallback.type).toBe('snapshot');

		// rollback throws SpaceRepoVerificationError
		env.setOpsMode('normal');
		env.setWriterRev(REV_1, [{ rkey: 'a', value: RECORD_1 }]);
		await expect(
			env.reader.syncRepo(WRITER, {
				head: { rev: REV_2, state: snapshot.state },
			}),
		).rejects.toThrow(SpaceRepoVerificationError);

		// RepoNotFound returns explicit empty result (both with and without head)
		env.setOpsMode('not_found');
		expect(await env.reader.syncRepo(WRITER)).toEqual({ type: 'empty' });
		expect(await env.reader.syncRepo(WRITER, { head })).toEqual({ type: 'empty' });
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
		const env = await createMockEnv();
		env.setCorruptMac(true);
		await expect(env.reader.getLatestCommit(WRITER)).rejects.toThrow(SpaceMacError);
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
			['RepoNotFound', 'not_found'],
			['SpaceNotFound', 'space_not_found'],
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

		// syncRepo returns empty for confirmed RepoNotFound, but throws SpaceRepoUnavailableError for
		// SpaceNotFound (never dropping data) and takendown
		env.setWriterError('RepoNotFound');
		expect(await env.reader.syncRepo(WRITER)).toEqual({ type: 'empty' });

		const head = { rev: REV_1, state: new LtHash().state() };
		env.setWriterError('SpaceNotFound');
		for (const opts of [undefined, { head }]) {
			const spaceNotFoundErr = await env.reader.syncRepo(WRITER, opts).catch((e: unknown) => e);
			expect(spaceNotFoundErr).toBeInstanceOf(SpaceRepoUnavailableError);
			if (spaceNotFoundErr instanceof SpaceRepoUnavailableError) {
				expect(spaceNotFoundErr.reason).toBe('space_not_found');
			}
		}

		env.setWriterError('RepoTakendown');
		await expect(env.reader.syncRepo(WRITER)).rejects.toThrow(SpaceRepoUnavailableError);

		// a writer host claiming SpaceDeleted cannot spoof SpaceDeletedError when the authority still authorizes
		env.setWriterError('SpaceDeleted');
		const spoofErr = await env.reader.listRecords(WRITER).catch((e: unknown) => e);
		expect(spoofErr).toBeInstanceOf(ClientResponseError);
		expect(spoofErr).not.toBeInstanceOf(SpaceDeletedError);

		// when the authority actually deleted the space, the re-check confirms SpaceDeletedError
		env.setAuthorityError('deleted');
		await expect(env.reader.listRecords(WRITER)).rejects.toThrow(SpaceDeletedError);
	});

	it('coalesces concurrent CredentialRevoked retries into one refresh and does not retry 400 InvalidCredential', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityDidKey = await authorityKey.exportPublicKey('did');

		let authorizeCalls = 0;
		let delegationCalls = 0;
		let revokedToken: string | undefined;
		let releaseSecondAuth: (() => void) | undefined;
		let releaseStraggler401: (() => void) | undefined;
		let writer401Count = 0;

		const mockFetch: typeof fetch = async (input, init) => {
			const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			const headers = new Headers(init?.headers);

			if (
				url.origin === 'https://authority.example' &&
				url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync'
			) {
				authorizeCalls++;
				const body: { credentialKey: DidKeyString } = await new Request(input, init).json();
				if (authorizeCalls === 2) {
					await new Promise<void>((resolve) => {
						releaseSecondAuth = resolve;
					});
				}
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				if (authorizeCalls === 1) {
					revokedToken = jwt;
				}
				return Response.json({ credential: jwt, spaceRev: REV_1 });
			}

			if (url.origin === 'https://alice.example' && url.pathname === '/xrpc/com.atproto.space.listRecords') {
				const jwt = parseSpaceCredentialAuth(headers.get('authorization'));
				if (jwt === revokedToken) {
					writer401Count++;
					if (writer401Count === 4) {
						// straggler fails only after the refresh has already cached the new credential
						await new Promise<void>((resolve) => {
							releaseStraggler401 = resolve;
						});
					}
					return Response.json({ error: 'CredentialRevoked', message: 'revoked' }, { status: 401 });
				}
				const verified = await verifySpaceToken('credential', jwt!, {
					getSigningKey: () => authorityDidKey,
					sub: SPACE,
				});
				await verifyCredentialPopHeaders(headers, verified.payload.cnf.kid);
				return Response.json({ records: [] });
			}

			return new Response('not found', { status: 404 });
		};

		const didResolver: DidDocumentResolver = {
			async resolve(did): Promise<DidDocument> {
				return {
					'@context': ['https://www.w3.org/ns/did/v1'],
					id: did,
					service: [
						{
							id: '#atproto_pds',
							type: 'AtprotoPersonalDataServer',
							serviceEndpoint: did === AUTHORITY ? 'https://authority.example' : 'https://alice.example',
						},
					],
				};
			},
		};

		const credentialResolver = new XrpcSpaceCredentialResolver({
			didResolver,
			delegationTokenProvider: async () => `del-${++delegationCalls}`,
			fetch: mockFetch,
		});
		const reader = new SpaceReader({ space: SPACE, credentialResolver, didResolver, fetch: mockFetch });

		// prime the initial credential that will be revoked
		await reader.authorize();
		expect(authorizeCalls).toBe(1);
		expect(delegationCalls).toBe(1);

		// launch 4 concurrent reads with the soon-revoked credential
		const reqs = [
			reader.listRecords(WRITER),
			reader.listRecords(WRITER),
			reader.listRecords(WRITER),
			reader.listRecords(WRITER),
		];

		// wait until the first 3 have hit 401 and coalesced onto the single refresh, and the 4th is held
		await vi.waitFor(() => {
			expect(releaseSecondAuth).toBeDefined();
			expect(releaseStraggler401).toBeDefined();
		});

		// finish the refresh first so the new credential is already cached when the 4th fails with 401
		releaseSecondAuth!();
		await Promise.all(reqs.slice(0, 3));

		// now release the 4th request's stale 401; it must reuse the already-refreshed credential
		releaseStraggler401!();
		await reqs[3];

		expect(authorizeCalls).toBe(2);
		expect(delegationCalls).toBe(2);

		// 400 InvalidCredential must not retry or re-mint a credential
		const env = await createMockEnv();
		await env.reader.authorize();
		const beforeAuthCount = env.getAuthorizeCount();
		env.setWriterError('InvalidCredential');
		const invalidCredErr = await env.reader.listRecords(WRITER).catch((e: unknown) => e);
		expect(invalidCredErr).toBeInstanceOf(ClientResponseError);
		expect(env.getAuthorizeCount()).toBe(beforeAuthCount);
	});

	it('refreshes writer DID before treating RepoNotFound as empty and follows writer PDS migration', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityDidKey = await authorityKey.exportPublicKey('did');

		const oldKemKey = await P256PrivateKeyExportable.createKeypair();
		const oldKemMultikey = await oldKemKey.exportPublicKey('multikey');

		const newKemKey = await P256PrivateKeyExportable.createKeypair();
		const newKemPriv = await newKemKey.exportPrivateKey('raw');
		const newKemDidKey = await newKemKey.exportPublicKey('did');
		const newKemMultikey = await newKemKey.exportPublicKey('multikey');

		let authorizeCalls = 0;
		let oldPdsCalls = 0;
		let newPdsCalls = 0;
		let oldPdsError: 'RepoNotFound' | 'RepoDeactivated' = 'RepoNotFound';
		let writerDidMode: 'migrated' | 'same-host' | 'refresh-error' = 'migrated';

		const mockFetch: typeof fetch = async (input, init) => {
			const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
			const headers = new Headers(init?.headers);

			if (
				url.origin === 'https://authority.example' &&
				url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync'
			) {
				authorizeCalls++;
				const body: { credentialKey: DidKeyString } = await new Request(input, init).json();
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt, spaceRev: REV_1 });
			}

			if (url.origin === 'https://alice-old.example') {
				oldPdsCalls++;
				return Response.json({ error: oldPdsError, message: oldPdsError }, { status: 400 });
			}

			if (url.origin === 'https://alice-new.example' && url.pathname === '/xrpc/com.atproto.space.getRepo') {
				newPdsCalls++;
				const jwt = parseSpaceCredentialAuth(headers.get('authorization'));
				const verified = await verifySpaceToken('credential', jwt!, {
					getSigningKey: () => authorityDidKey,
					sub: SPACE,
				});
				await verifyCredentialPopHeaders(headers, verified.payload.cnf.kid);

				const { commit, archive } = await writeSpaceRepoArchive({
					space: SPACE,
					repo: WRITER,
					rev: REV_1,
					records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
				});
				const macReq = parseMacRequest(headers.get('accept-signature'), COMMIT_MAC_PROFILE)!;
				const secret = await decapsulate(newKemPriv, macReq.keyShare, newKemDidKey);
				const macHeaders = (await createCommitMacHeaders(commit, { ...macReq, secret })).headers;
				return new Response(archive, {
					status: 200,
					headers: { 'content-type': 'application/vnd.dasl.star', ...macHeaders },
				});
			}

			return new Response('not found', { status: 404 });
		};

		const didResolver: DidDocumentResolver = {
			async resolve(did, opts): Promise<DidDocument> {
				if (did === AUTHORITY) {
					return {
						'@context': ['https://www.w3.org/ns/did/v1'],
						id: AUTHORITY,
						service: [
							{
								id: '#atproto_pds',
								type: 'AtprotoPersonalDataServer',
								serviceEndpoint: 'https://authority.example',
							},
						],
					};
				}

				if (opts?.noCache && writerDidMode === 'refresh-error') {
					throw new Error('PLC directory unavailable');
				}

				const migrated = opts?.noCache && writerDidMode === 'migrated';
				return {
					'@context': ['https://www.w3.org/ns/did/v1'],
					id: WRITER,
					verificationMethod: [
						{
							id: `${WRITER}#atproto_kem`,
							type: 'Multikey',
							controller: WRITER,
							publicKeyMultibase: migrated ? newKemMultikey : oldKemMultikey,
						},
					],
					service: [
						{
							id: '#atproto_pds',
							type: 'AtprotoPersonalDataServer',
							serviceEndpoint: migrated ? 'https://alice-new.example' : 'https://alice-old.example',
						},
					],
				};
			},
		};

		const credentialResolver = new XrpcSpaceCredentialResolver({ didResolver, fetch: mockFetch });
		const reader = new SpaceReader({ space: SPACE, credentialResolver, didResolver, fetch: mockFetch });

		// writer migrated PDS: stale PDS returns RepoNotFound -> refreshes DID & KEM key, succeeds on
		// the new PDS in one shot without re-minting the space credential
		await reader.authorize();
		expect(authorizeCalls).toBe(1);

		const migratedOnNotFound = await reader.syncRepo(WRITER);
		expect(migratedOnNotFound.type).toBe('snapshot');
		expect(oldPdsCalls).toBe(1);
		expect(newPdsCalls).toBe(1);
		expect(authorizeCalls).toBe(1);

		// writer migrated PDS: stale PDS returns RepoDeactivated -> refreshes DID & succeeds
		oldPdsError = 'RepoDeactivated';
		oldPdsCalls = 0;
		newPdsCalls = 0;
		const migratedOnDeactivated = await reader.syncRepo(WRITER);
		expect(migratedOnDeactivated.type).toBe('snapshot');
		expect(oldPdsCalls).toBe(1);
		expect(newPdsCalls).toBe(1);
		expect(authorizeCalls).toBe(1);

		// confirmed RepoNotFound (same PDS after DID refresh) -> returns empty without a second PDS call
		writerDidMode = 'same-host';
		oldPdsError = 'RepoNotFound';
		oldPdsCalls = 0;
		expect(await reader.syncRepo(WRITER)).toEqual({ type: 'empty' });
		expect(oldPdsCalls).toBe(1);

		// RepoNotFound when DID refresh fails -> fails closed instead of returning empty
		writerDidMode = 'refresh-error';
		oldPdsError = 'RepoNotFound';
		await expect(reader.syncRepo(WRITER)).rejects.toThrow('PLC directory unavailable');

		// RepoDeactivated when DID refresh fails -> surfaces RepoDeactivated unavailable error
		oldPdsError = 'RepoDeactivated';
		const deactivatedErr = await reader.syncRepo(WRITER).catch((e: unknown) => e);
		expect(deactivatedErr).toBeInstanceOf(SpaceRepoUnavailableError);
		if (deactivatedErr instanceof SpaceRepoUnavailableError) {
			expect(deactivatedErr.reason).toBe('deactivated');
		}
	});

	it('tolerates null cursors in listWriters and getWriterSet()', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const didResolver: DidDocumentResolver = {
			resolve: async (did) => ({
				id: did,
				service: [
					{
						id: '#atproto_pds',
						type: 'AtprotoPersonalDataServer',
						serviceEndpoint: 'https://authority.example',
					},
				],
			}),
		};
		const mockFetch: typeof globalThis.fetch = async (input, init) => {
			const req = new Request(input, init);
			const url = new URL(req.url);
			if (url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync') {
				const body: { credentialKey: DidKeyString } = await req.json();
				const credential = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential });
			}
			if (url.pathname === '/xrpc/com.atproto.space.listWriters') {
				return Response.json({
					repos: [
						{
							$type: 'com.atproto.space.defs#repoWrite',
							repo: WRITER,
							repoRev: REV_1,
							data: CBOR.toBytes(new LtHash().digestSync()),
							spaceRev: REV_1,
						},
					],
					cursor: null,
				});
			}
			return new Response('not found', { status: 404 });
		};
		const credentialResolver = new XrpcSpaceCredentialResolver({ didResolver, fetch: mockFetch });
		const reader = new SpaceReader({ space: SPACE, credentialResolver, didResolver, fetch: mockFetch });

		const page = await reader.listWriters();
		expect(page.cursor).toBeUndefined();
		expect(page.repos).toHaveLength(1);
		expect(page.repos[0]!.type).toBe('repo_write');

		const listed = await reader.getWriterSet();
		expect(listed.writers.map((w) => w.repo)).toEqual([WRITER]);
	});
});

describe('SpaceReader.checkStatus', () => {
	it('bypasses cache and maps authority responses into SpaceStatus arms while throwing caller/network errors', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let authorizeCalls = 0;
		let mode:
			| { kind: 'ok'; spaceRev?: Tid }
			| { kind: 'xrpc'; error: string; status: number }
			| { kind: 'network' } = { kind: 'ok', spaceRev: REV_1 };

		let delegationShouldFail = false;

		const didResolver: DidDocumentResolver = {
			resolve: async (did) => ({
				id: did,
				service: [
					{
						id: '#atproto_pds',
						type: 'AtprotoPersonalDataServer',
						serviceEndpoint: 'https://authority.example',
					},
				],
			}),
		};

		const mockFetch: typeof globalThis.fetch = async (input, init) => {
			const req = new Request(input, init);
			const url = new URL(req.url);
			if (url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync') {
				authorizeCalls++;
				if (mode.kind === 'network') {
					throw new Error('connection reset');
				}
				if (mode.kind === 'xrpc') {
					return Response.json({ error: mode.error }, { status: mode.status });
				}
				const body: { credentialKey: DidKeyString } = await req.json();
				const credential = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential, spaceRev: mode.spaceRev });
			}
			return new Response('not found', { status: 404 });
		};

		const credentialResolver = new XrpcSpaceCredentialResolver({
			didResolver,
			fetch: mockFetch,
			delegationTokenProvider: async () => {
				if (delegationShouldFail) {
					throw new Error('session expired');
				}
				return 'del-tok';
			},
		});
		const reader = new SpaceReader({ space: SPACE, credentialResolver, didResolver, fetch: mockFetch });

		// prime cache
		const first = await reader.authorize();
		expect(first.spaceRev).toBe(REV_1);
		expect(authorizeCalls).toBe(1);

		// checkStatus() bypasses cached credential and observes updated spaceRev
		mode = { kind: 'ok', spaceRev: REV_2 };
		const live = await reader.checkStatus();
		expect(live.type).toBe('available');
		if (live.type === 'available') {
			expect(live.credential.spaceRev).toBe(REV_2);
		}
		expect(authorizeCalls).toBe(2);

		// SpaceDeleted -> deleted (and evicts cached credential)
		mode = { kind: 'xrpc', error: 'SpaceDeleted', status: 410 };
		expect(await reader.checkStatus()).toEqual({ type: 'deleted' });

		// SpaceAccessDeniedError reasons -> denied
		for (const [wire, reason] of [
			['SpaceNotFound', 'not_found'],
			['AccountNotAuthorized', 'account_not_authorized'],
			['AppNotAuthorized', 'app_not_authorized'],
			['NotAuthorized', 'not_authorized'],
		] as const) {
			mode = { kind: 'xrpc', error: wire, status: wire === 'SpaceNotFound' ? 404 : 403 };
			expect(await reader.checkStatus()).toEqual({ type: 'denied', reason });
		}

		// SpaceSuspendedError reasons -> suspended
		for (const [wire, reason] of [
			['RepoTakendown', 'takendown'],
			['RepoDeactivated', 'deactivated'],
			['RepoSuspended', 'suspended'],
		] as const) {
			mode = { kind: 'xrpc', error: wire, status: 400 };
			expect(await reader.checkStatus()).toEqual({ type: 'suspended', reason });
		}

		// token rejection still throws
		mode = { kind: 'xrpc', error: 'InvalidDelegationToken', status: 400 };
		await expect(reader.checkStatus()).rejects.toThrow(SpaceTokenRejectedError);

		// network failure still throws
		mode = { kind: 'network' };
		await expect(reader.checkStatus()).rejects.toThrow(FailedSpaceCredentialResolutionError);

		// delegation provider failure still throws
		mode = { kind: 'ok', spaceRev: REV_2 };
		delegationShouldFail = true;
		await expect(reader.checkStatus()).rejects.toThrow(SpaceDelegationError);
		delegationShouldFail = false;

		// pre-aborted signal throws signal.reason
		const ac = new AbortController();
		ac.abort(new Error('probe aborted'));
		await expect(reader.checkStatus({ signal: ac.signal })).rejects.toThrow('probe aborted');
	});
});

describe('SpaceReader.sync', () => {
	const WRITER_A: Did = 'did:example:writer-a';
	const WRITER_B: Did = 'did:example:writer-b';
	const WRITER_C: Did = 'did:example:writer-c';
	const WRITER_D: Did = 'did:example:writer-d';
	const WRITER_E: Did = 'did:example:writer-e';
	const REV_4: Tid = '3kbcq3p7ad42e';
	const REV_5: Tid = '3kbcq3p7ad42f';

	interface WriterConfig {
		did: Did;
		spaceRev: Tid;
		removed?: boolean;
		repoRev?: Tid;
		records?: { collection: 'app.bsky.feed.post'; rkey: string; value: Record<string, unknown> }[];
		ops?: {
			rev: Tid;
			collection: 'app.bsky.feed.post';
			rkey: string;
			cid: string | null;
			prev: string | null;
			value?: Record<string, unknown>;
		}[];
		didMode?: 'ok' | 'no_pds' | 'invalid_pds' | 'no_kem_key' | 'invalid_kem_key';
		hostError?: { error: string; status: number } | 'network';
		delayMs?: number;
		onSyncStart?: () => void;
		onSyncEnd?: () => void;
	}

	const setupMultiWriterEnv = async (
		writers: WriterConfig[],
		opts?: {
			authorityListError?: { error: string; status: number };
			authorityAuthErrorAfterFirst?: { error: string; status: number };
			revokeOnWriter?: Did;
			delegationShouldFailOnRetry?: boolean;
		},
	) => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityDidKey = await authorityKey.exportPublicKey('did');

		const writerState = new Map<
			string,
			{
				cfg: WriterConfig;
				kemPriv: Uint8Array<ArrayBuffer>;
				kemDidKey: DidKeyString;
				kemMultikey: string;
				archive: Uint8Array<ArrayBuffer>;
				commit: Awaited<ReturnType<typeof writeSpaceRepoArchive>>['commit'];
				state: Uint8Array<ArrayBuffer>;
				syncCalls: number;
			}
		>();

		for (const cfg of writers) {
			const kemKeypair = await P256PrivateKeyExportable.createKeypair();
			const kemPriv = await kemKeypair.exportPrivateKey('raw');
			const kemDidKey = await kemKeypair.exportPublicKey('did');
			const kemMultikey = await kemKeypair.exportPublicKey('multikey');
			const built = await writeSpaceRepoArchive({
				space: SPACE,
				repo: cfg.did,
				rev: cfg.repoRev ?? REV_1,
				records: cfg.records ?? [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
			});
			writerState.set(cfg.did, {
				cfg,
				kemPriv,
				kemDidKey,
				kemMultikey,
				archive: built.archive,
				commit: built.commit,
				state: built.state,
				syncCalls: 0,
			});
		}

		let authCount = 0;
		let delCount = 0;

		const didResolver: DidDocumentResolver = {
			resolve: async (did) => {
				if (did === AUTHORITY) {
					return {
						id: AUTHORITY,
						service: [
							{
								id: '#atproto_pds',
								type: 'AtprotoPersonalDataServer',
								serviceEndpoint: 'https://authority.example',
							},
						],
					};
				}

				const ws = writerState.get(did);
				if (!ws) {
					throw new Error(`unknown DID: ${did}`);
				}

				const mode = ws.cfg.didMode ?? 'ok';
				if (mode === 'no_pds') {
					return { id: did };
				}
				if (mode === 'invalid_pds') {
					return {
						id: did,
						service: [
							{
								id: '#atproto_pds',
								type: 'AtprotoPersonalDataServer',
								serviceEndpoint: 'http://evil.example',
							},
						],
					};
				}
				if (mode === 'no_kem_key') {
					return {
						id: did,
						service: [
							{
								id: '#atproto_pds',
								type: 'AtprotoPersonalDataServer',
								serviceEndpoint: `https://${did.replace(/:/g, '-')}.example`,
							},
						],
					};
				}
				if (mode === 'invalid_kem_key') {
					return {
						id: did,
						verificationMethod: [
							{
								id: `${did}#atproto_kem`,
								type: 'Multikey',
								controller: did,
								publicKeyMultibase: 'not-a-valid-key',
							},
						],
						service: [
							{
								id: '#atproto_pds',
								type: 'AtprotoPersonalDataServer',
								serviceEndpoint: `https://${did.replace(/:/g, '-')}.example`,
							},
						],
					};
				}

				return {
					id: did,
					verificationMethod: [
						{
							id: `${did}#atproto_kem`,
							type: 'Multikey',
							controller: did,
							publicKeyMultibase: ws.kemMultikey,
						},
					],
					service: [
						{
							id: '#atproto_pds',
							type: 'AtprotoPersonalDataServer',
							serviceEndpoint: `https://${did.replace(/:/g, '-')}.example`,
						},
					],
				};
			},
		};

		const mockFetch: typeof globalThis.fetch = async (input, init) => {
			const req = new Request(input, init);
			const url = new URL(req.url);

			if (url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync') {
				authCount++;
				if (authCount > 1 && opts?.authorityAuthErrorAfterFirst) {
					return Response.json(
						{ error: opts.authorityAuthErrorAfterFirst.error },
						{ status: opts.authorityAuthErrorAfterFirst.status },
					);
				}
				const body: { credentialKey: DidKeyString } = await req.json();
				const credential = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential });
			}

			if (url.pathname === '/xrpc/com.atproto.space.listWriters') {
				if (opts?.authorityListError) {
					return Response.json(
						{ error: opts.authorityListError.error },
						{ status: opts.authorityListError.status },
					);
				}
				const cursor = url.searchParams.get('cursor');
				const entries = writers
					.filter((w) => cursor === null || w.spaceRev > cursor)
					.toSorted((a, b) => (a.spaceRev < b.spaceRev ? -1 : a.spaceRev > b.spaceRev ? 1 : 0))
					.map((w) => {
						if (w.removed) {
							return {
								$type: 'com.atproto.space.defs#repoRemoved',
								repo: w.did,
								spaceRev: w.spaceRev,
							};
						}
						const ws = writerState.get(w.did)!;
						return {
							$type: 'com.atproto.space.defs#repoWrite',
							repo: w.did,
							repoRev: ws.commit.rev,
							data: CBOR.toBytes(ws.commit.data),
							spaceRev: w.spaceRev,
						};
					});
				return Response.json({
					repos: entries,
					cursor: entries.length > 0 ? entries[entries.length - 1]!.spaceRev : undefined,
				});
			}

			const repoParam = url.searchParams.get('repo');
			const ws = repoParam !== null ? writerState.get(repoParam) : undefined;
			if (ws === undefined) {
				return new Response('not found', { status: 404 });
			}

			// verify credential
			const jwt = parseSpaceCredentialAuth(req.headers.get('authorization'));
			const verified = await verifySpaceToken('credential', jwt!, {
				getSigningKey: () => authorityDidKey,
				sub: SPACE,
			});
			await verifyCredentialPopHeaders(req.headers, verified.payload.cnf.kid);

			ws.syncCalls++;
			ws.cfg.onSyncStart?.();

			try {
				if (ws.cfg.delayMs) {
					await new Promise<void>((resolve, reject) => {
						const timer = setTimeout(resolve, ws.cfg.delayMs);
						req.signal.addEventListener(
							'abort',
							() => {
								clearTimeout(timer);
								reject(req.signal.reason);
							},
							{ once: true },
						);
					});
				}

				if (opts?.revokeOnWriter === repoParam) {
					return Response.json({ error: 'CredentialRevoked' }, { status: 401 });
				}

				if (ws.cfg.hostError === 'network') {
					throw new Error('writer PDS unreachable');
				}
				if (ws.cfg.hostError) {
					return Response.json({ error: ws.cfg.hostError.error }, { status: ws.cfg.hostError.status });
				}

				const macReq = parseMacRequest(req.headers.get('accept-signature'), COMMIT_MAC_PROFILE)!;
				const secret = await decapsulate(ws.kemPriv, macReq.keyShare, ws.kemDidKey);
				const macHeaders = (await createCommitMacHeaders(ws.commit, { ...macReq, secret })).headers;

				if (url.pathname === '/xrpc/com.atproto.space.listRepoOps') {
					return Response.json(
						{
							commit: {
								ver: 1,
								space: SPACE,
								repo: ws.cfg.did,
								rev: ws.commit.rev,
								data: CBOR.toBytes(ws.commit.data),
							},
							ops: ws.cfg.ops ?? [],
						},
						{ headers: macHeaders },
					);
				}

				if (url.pathname === '/xrpc/com.atproto.space.getRepo') {
					return new Response(ws.archive, {
						status: 200,
						headers: { 'content-type': 'application/vnd.dasl.star', ...macHeaders },
					});
				}

				return new Response('not found', { status: 404 });
			} finally {
				ws.cfg.onSyncEnd?.();
			}
		};

		const credentialResolver = new XrpcSpaceCredentialResolver({
			didResolver,
			fetch: mockFetch,
			delegationTokenProvider: async () => {
				delCount++;
				if (delCount > 1 && opts?.delegationShouldFailOnRetry) {
					throw new Error('delegation expired mid-sync');
				}
				return `del-${delCount}`;
			},
		});
		const reader = new SpaceReader({ space: SPACE, credentialResolver, didResolver, fetch: mockFetch });

		return { reader, writerState };
	};

	it('runs a full sync without head, yields active snapshots and removals, and returns completed result', async () => {
		const { reader } = await setupMultiWriterEnv([
			{
				did: WRITER_A,
				spaceRev: REV_1,
				repoRev: REV_1,
				records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
			},
			{ did: WRITER_B, spaceRev: REV_2, removed: true },
			{
				did: WRITER_C,
				spaceRev: REV_3,
				repoRev: REV_2,
				records: [{ collection: 'app.bsky.feed.post', rkey: 'b', value: RECORD_2 }],
			},
		]);

		const run = reader.sync({ concurrency: 2 });
		// result() throws before iteration completes
		expect(() => run.result()).toThrow(/not finished/);

		const outcomes: SpaceWriterOutcome[] = [];
		for await (const outcome of run) {
			outcomes.push(outcome);
		}

		// second iteration throws
		expect(() => run[Symbol.asyncIterator]()).toThrow(/already been iterated/);

		expect(outcomes).toHaveLength(3);
		const byRepo = new Map(outcomes.map((o) => [o.repo, o]));
		expect(byRepo.get(WRITER_A)).toMatchObject({
			type: 'synced',
			repo: WRITER_A,
			spaceRev: REV_1,
			result: { type: 'snapshot' },
		});
		expect(byRepo.get(WRITER_B)).toEqual({ type: 'removed', repo: WRITER_B, spaceRev: REV_2 });
		expect(byRepo.get(WRITER_C)).toMatchObject({
			type: 'synced',
			repo: WRITER_C,
			spaceRev: REV_3,
			result: { type: 'snapshot' },
		});

		const end = run.result();
		expect(end.type).toBe('completed');
		if (end.type === 'completed') {
			expect(end.complete).toBe(true);
			expect(end.writers).toEqual([WRITER_A, WRITER_C]);
			expect(end.failed).toEqual([]);
			expect(end.checkpoint.spaceRev).toBe(REV_3);
		}
	});

	it('skips already up-to-date writers using head + LtHash digest while keeping them in end.writers', async () => {
		const initialA = await writeSpaceRepoArchive({
			space: SPACE,
			repo: WRITER_A,
			rev: REV_1,
			records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
		});
		const initialB = await writeSpaceRepoArchive({
			space: SPACE,
			repo: WRITER_B,
			rev: REV_1,
			records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
		});

		const { reader, writerState } = await setupMultiWriterEnv([
			// WRITER_A: matches head.rev AND head.state digest -> skipped with 0 network calls
			{
				did: WRITER_A,
				spaceRev: REV_1,
				repoRev: REV_1,
				records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
			},
			// WRITER_B: head.rev === repoRev, but digest mismatches -> MUST sync and recover via snapshot
			{
				did: WRITER_B,
				spaceRev: REV_2,
				repoRev: REV_1,
				records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_2 }],
			},
			// WRITER_C: head.rev > repoRev -> skipped with 0 network calls
			{
				did: WRITER_C,
				spaceRev: REV_3,
				repoRev: REV_1,
				records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
			},
			// WRITER_D: head is behind -> synced incrementally
			{
				did: WRITER_D,
				spaceRev: REV_4,
				repoRev: REV_2,
				records: [
					{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 },
					{ collection: 'app.bsky.feed.post', rkey: 'b', value: RECORD_2 },
				],
				ops: [
					{
						rev: REV_2,
						collection: 'app.bsky.feed.post',
						rkey: 'b',
						cid: CID.toString(RECORD_2_CID),
						prev: null,
						value: RECORD_2,
					},
				],
			},
		]);

		const heads = new Map<Did, SpaceRepoHead>([
			[WRITER_A, { rev: REV_1, state: initialA.state }],
			[WRITER_B, { rev: REV_1, state: initialB.state }],
			[WRITER_C, { rev: REV_2, state: new LtHash().state() }],
			[WRITER_D, { rev: REV_1, state: initialA.state }],
		]);

		const run = reader.sync({
			head: (repo) => heads.get(repo),
		});

		const outcomes: SpaceWriterOutcome[] = [];
		for await (const outcome of run) {
			outcomes.push(outcome);
		}

		expect(writerState.get(WRITER_A)!.syncCalls).toBe(0);
		expect(writerState.get(WRITER_C)!.syncCalls).toBe(0);
		expect(writerState.get(WRITER_B)!.syncCalls).toBeGreaterThan(0);
		expect(writerState.get(WRITER_D)!.syncCalls).toBeGreaterThan(0);

		const byRepo = new Map(outcomes.map((o) => [o.repo, o]));
		expect(byRepo.has(WRITER_A)).toBe(false);
		expect(byRepo.has(WRITER_C)).toBe(false);
		expect(byRepo.get(WRITER_B)).toMatchObject({ type: 'synced', result: { type: 'snapshot' } });
		expect(byRepo.get(WRITER_D)).toMatchObject({ type: 'synced', result: { type: 'changes' } });

		const end = run.result();
		expect(end.type).toBe('completed');
		if (end.type === 'completed') {
			expect(end.complete).toBe(true);
			// skipped writers remain in end.writers so full-sync pruning does not drop them
			expect(end.writers).toEqual([WRITER_A, WRITER_B, WRITER_C, WRITER_D]);
			expect(end.checkpoint.spaceRev).toBe(REV_4);
		}
	});

	it('classifies unavailable vs failed writers and advances checkpoint only past the contiguous settled prefix', async () => {
		const { reader } = await setupMultiWriterEnv([
			// settled: unavailable (no_kem_key)
			{ did: WRITER_A, spaceRev: REV_2, didMode: 'no_kem_key' },
			// settled: unavailable (space_not_found)
			{ did: WRITER_B, spaceRev: REV_3, hostError: { error: 'SpaceNotFound', status: 404 } },
			// FAILED: transient 503 -> blocks checkpoint here!
			{ did: WRITER_C, spaceRev: REV_4, hostError: { error: 'UpstreamTimeout', status: 503 } },
			// settled after failure: synced successfully (still yielded, but checkpoint stops at REV_3)
			{ did: WRITER_D, spaceRev: REV_5 },
		]);

		// incremental sync with a failure preserves seenAt and stops at REV_3
		const priorSeenAt = Date.now() - 60_000;
		const priorCheckpoint: SpaceCheckpoint = { spaceRev: REV_1, seenAt: priorSeenAt };
		const incSync = reader.sync({ checkpoint: priorCheckpoint, concurrency: 4 });
		const incOutcomes: SpaceWriterOutcome[] = [];
		for await (const outcome of incSync) {
			incOutcomes.push(outcome);
		}

		const byRepo = new Map(incOutcomes.map((o) => [o.repo, o]));
		const writerAOutcome = byRepo.get(WRITER_A);
		expect(writerAOutcome).toMatchObject({
			type: 'unavailable',
			repo: WRITER_A,
			spaceRev: REV_2,
			reason: 'no_kem_key',
		});
		if (writerAOutcome?.type === 'unavailable') {
			expect(writerAOutcome.error).toBeInstanceOf(SpaceHostResolutionError);
		}
		expect(byRepo.get(WRITER_B)).toMatchObject({
			type: 'unavailable',
			repo: WRITER_B,
			spaceRev: REV_3,
			reason: 'space_not_found',
		});
		expect(byRepo.get(WRITER_C)).toMatchObject({
			type: 'failed',
			repo: WRITER_C,
			spaceRev: REV_4,
		});
		expect(byRepo.get(WRITER_D)).toMatchObject({
			type: 'synced',
			repo: WRITER_D,
			spaceRev: REV_5,
			result: { type: 'snapshot' },
		});

		const incEnd = incSync.result();
		expect(incEnd.type).toBe('completed');
		if (incEnd.type === 'completed') {
			expect(incEnd.complete).toBe(false);
			expect(incEnd.failed).toEqual([WRITER_C]);
			expect(incEnd.checkpoint).toEqual({ spaceRev: REV_3, seenAt: priorSeenAt });
		}

		// full sync where index 0 fails: omits spaceRev so next sync stays whole, refreshes seenAt
		const { reader: firstFailReader } = await setupMultiWriterEnv([
			{ did: WRITER_A, spaceRev: REV_1, hostError: 'network' },
			{ did: WRITER_B, spaceRev: REV_2, didMode: 'no_pds' },
			{ did: WRITER_C, spaceRev: REV_3, didMode: 'invalid_pds' },
			{ did: WRITER_D, spaceRev: REV_4, didMode: 'invalid_kem_key' },
			{ did: WRITER_E, spaceRev: REV_5, hostError: { error: 'RepoDeactivated', status: 400 } },
		]);

		const fullSync = firstFailReader.sync({
			// expired prior checkpoint with a higher spaceRev -> full listing must NOT keep REV_5 past failing REV_1
			checkpoint: { spaceRev: REV_5, seenAt: Date.now() - SPACE_REMOVAL_RETENTION_MS - 1_000 },
		});
		const fullOutcomes: SpaceWriterOutcome[] = [];
		for await (const outcome of fullSync) {
			fullOutcomes.push(outcome);
		}
		const fullByRepo = new Map(fullOutcomes.map((o) => [o.repo, o]));
		expect(fullByRepo.get(WRITER_A)).toMatchObject({ type: 'failed' });
		expect(fullByRepo.get(WRITER_B)).toMatchObject({ type: 'unavailable', reason: 'no_pds' });
		expect(fullByRepo.get(WRITER_C)).toMatchObject({ type: 'unavailable', reason: 'invalid_pds' });
		expect(fullByRepo.get(WRITER_D)).toMatchObject({ type: 'unavailable', reason: 'invalid_kem_key' });
		expect(fullByRepo.get(WRITER_E)).toMatchObject({ type: 'unavailable', reason: 'deactivated' });

		const fullEnd = fullSync.result();
		expect(fullEnd.type).toBe('completed');
		if (fullEnd.type === 'completed') {
			expect(fullEnd.complete).toBe(true);
			expect(fullEnd.failed).toEqual([WRITER_A]);
			expect(fullEnd.checkpoint.spaceRev).toBeUndefined();
		}

		// full sync where index 0 settles and index 1 fails: advances spaceRev to REV_1 (not expired REV_5)
		const { reader: midFailFullReader } = await setupMultiWriterEnv([
			{ did: WRITER_A, spaceRev: REV_1 },
			{ did: WRITER_B, spaceRev: REV_2, hostError: 'network' },
		]);
		const midFailFullSync = midFailFullReader.sync({
			checkpoint: { spaceRev: REV_5, seenAt: Date.now() - SPACE_REMOVAL_RETENTION_MS - 1_000 },
		});
		for await (const _o of midFailFullSync) {
			// drain
		}
		const midFailFullEnd = midFailFullSync.result();
		expect(midFailFullEnd.type).toBe('completed');
		if (midFailFullEnd.type === 'completed') {
			expect(midFailFullEnd.complete).toBe(true);
			expect(midFailFullEnd.failed).toEqual([WRITER_B]);
			expect(midFailFullEnd.checkpoint.spaceRev).toBe(REV_1);
		}
	});

	it('returns space-level deleted/denied/suspended on listing errors and mid-sync authority revocation', async () => {
		// authority error during listWriters -> returns union arm with 0 yielded outcomes
		for (const [wire, status, expected] of [
			['SpaceDeleted', 410, { type: 'deleted' }],
			['SpaceNotFound', 404, { type: 'denied', reason: 'not_found' }],
			['RepoTakendown', 400, { type: 'suspended', reason: 'takendown' }],
		] as const) {
			const { reader } = await setupMultiWriterEnv([{ did: WRITER_A, spaceRev: REV_1 }], {
				authorityListError: { error: wire, status },
			});
			const run = reader.sync();
			const outcomes: SpaceWriterOutcome[] = [];
			for await (const o of run) {
				outcomes.push(o);
			}
			expect(outcomes).toEqual([]);
			expect(run.result()).toEqual(expected);
		}

		// mid-sync: credential revoked on WRITER_A -> re-authorize gets SpaceDeleted / SpaceNotFound / RepoSuspended
		for (const [wire, status, expected] of [
			['SpaceDeleted', 410, { type: 'deleted' }],
			['SpaceNotFound', 404, { type: 'denied', reason: 'not_found' }],
			['RepoSuspended', 400, { type: 'suspended', reason: 'suspended' }],
		] as const) {
			const { reader } = await setupMultiWriterEnv(
				[
					{ did: WRITER_A, spaceRev: REV_1 },
					{ did: WRITER_B, spaceRev: REV_2, delayMs: 200 },
				],
				{
					revokeOnWriter: WRITER_A,
					authorityAuthErrorAfterFirst: { error: wire, status },
				},
			);
			const run = reader.sync({ concurrency: 2 });
			for await (const _o of run) {
				// drain
			}
			expect(run.result()).toEqual(expected);
		}

		// unexpected 500 during listWriters still throws
		const { reader: errReader } = await setupMultiWriterEnv([{ did: WRITER_A, spaceRev: REV_1 }], {
			authorityListError: { error: 'InternalServerError', status: 500 },
		});
		const errSync = errReader.sync();
		await expect(async () => {
			for await (const _o of errSync) {
				// drain
			}
		}).rejects.toThrow(ClientResponseError);
		expect(() => errSync.result()).toThrow(/not finished/);
	});

	it('enforces bounded concurrency, propagates caller callback/delegation errors, and cancels on break or abort', async () => {
		// invalid concurrency throws RangeError
		const { reader: baseReader } = await setupMultiWriterEnv([]);
		expect(() => baseReader.sync({ concurrency: 0 })).toThrow(RangeError);
		expect(() => baseReader.sync({ concurrency: 1.5 })).toThrow(RangeError);

		// peak concurrency never exceeds configured bound
		let inFlight = 0;
		let peak = 0;
		const { reader: boundedReader } = await setupMultiWriterEnv(
			[WRITER_A, WRITER_B, WRITER_C, WRITER_D, WRITER_E].map((did, i) => ({
				did,
				spaceRev: [REV_1, REV_2, REV_3, REV_4, REV_5][i]!,
				delayMs: 15,
				onSyncStart: () => {
					inFlight++;
					peak = Math.max(peak, inFlight);
				},
				onSyncEnd: () => {
					inFlight--;
				},
			})),
		);
		const boundedSync = boundedReader.sync({ concurrency: 2 });
		let count = 0;
		for await (const _outcome of boundedSync) {
			count++;
		}
		expect(count).toBe(5);
		expect(peak).toBeLessThanOrEqual(2);
		expect(boundedSync.result()).toMatchObject({ type: 'completed', failed: [] });

		// early break aborts in-flight syncs and leaves sync.result() throwing
		const breakSync = boundedReader.sync({ concurrency: 2 });
		for await (const _outcome of breakSync) {
			break;
		}
		expect(() => breakSync.result()).toThrow(/not finished/);

		// caller head() error throws rather than turning into 'failed'
		const headBoom = new Error('local db offline');
		const headErrSync = boundedReader.sync({
			head: () => {
				throw headBoom;
			},
		});
		await expect(async () => {
			for await (const _o of headErrSync) {
				// drain
			}
		}).rejects.toThrow(headBoom);

		// caller invalid head.state throws TypeError
		const badStateSync = boundedReader.sync({
			head: () => ({ rev: REV_1, state: new Uint8Array(10) }),
		});
		await expect(async () => {
			for await (const _o of badStateSync) {
				// drain
			}
		}).rejects.toThrow(TypeError);

		// caller lookup() error throws rather than turning into 'failed'
		const initialA = await writeSpaceRepoArchive({
			space: SPACE,
			repo: WRITER_A,
			rev: REV_1,
			records: [{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 }],
		});
		const lookupBoom = new Error('lookup db failed');
		const { reader: lookupReader } = await setupMultiWriterEnv([
			{
				did: WRITER_A,
				spaceRev: REV_2,
				repoRev: REV_2,
				records: [
					{ collection: 'app.bsky.feed.post', rkey: 'a', value: RECORD_1 },
					{ collection: 'app.bsky.feed.post', rkey: 'b', value: RECORD_2 },
				],
				ops: [
					{
						rev: REV_2,
						collection: 'app.bsky.feed.post',
						rkey: 'b',
						cid: CID.toString(RECORD_2_CID),
						prev: null,
						value: RECORD_2,
					},
				],
			},
		]);
		const lookupErrSync = lookupReader.sync({
			head: () => ({ rev: REV_1, state: initialA.state }),
			lookup: () => {
				throw lookupBoom;
			},
		});
		await expect(async () => {
			for await (const _o of lookupErrSync) {
				// drain
			}
		}).rejects.toThrow(lookupBoom);

		// mid-sync delegation failure throws SpaceDelegationError
		const { reader: delFailReader } = await setupMultiWriterEnv([{ did: WRITER_A, spaceRev: REV_1 }], {
			revokeOnWriter: WRITER_A,
			delegationShouldFailOnRetry: true,
		});
		const delFailSync = delFailReader.sync();
		await expect(async () => {
			for await (const _o of delFailSync) {
				// drain
			}
		}).rejects.toThrow(SpaceDelegationError);

		// signal abort throws signal.reason
		const ac = new AbortController();
		const abortSync = boundedReader.sync({ concurrency: 2, signal: ac.signal });
		setTimeout(() => ac.abort(new Error('sync cancelled')), 5);
		await expect(async () => {
			for await (const _o of abortSync) {
				// drain
			}
		}).rejects.toThrow('sync cancelled');
	});
});
