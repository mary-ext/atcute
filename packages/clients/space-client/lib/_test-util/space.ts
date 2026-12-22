import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { P256PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, Tid } from '@atcute/lexicons/syntax';
import { decapsulate } from '@atcute/space/kem';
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
import { verifySpaceToken } from '@atcute/space/token';

import { expect } from 'vitest';

import { XrpcSpaceCredentialResolver, type XrpcSpaceCredentialResolverOptions } from '../credentials.ts';
import { SpaceReader } from '../reader.ts';

import {
	AUTHORITY,
	AUTHORITY_PDS,
	type FakeAuthority,
	SPACE,
	createAuthority,
	didDoc,
	xrpcError,
} from './authority.ts';

export const COLLECTION = 'app.bsky.feed.post';

/** revisions in ascending order */
export const REVS = [
	'3kbcq3p7ad42b',
	'3kbcq3p7ad42c',
	'3kbcq3p7ad42d',
	'3kbcq3p7ad42e',
	'3kbcq3p7ad42f',
] as const;

type RecordValue = Record<string, unknown>;

export interface FakeOp {
	rev: Tid;
	collection: string;
	rkey: string;
	cid: string | null;
	prev: string | null;
	value?: RecordValue;
}

type Intercept = (method: string, request: Request) => Response | void | Promise<Response | void>;

export interface FakeWriter {
	did: Did;
	pds: string;
	/** revision of the space when it last changed */
	spaceRev: Tid;
	/** whether it has left the space */
	removed: boolean;
	/** revision of its repository */
	rev: Tid;
	/** records by their record key */
	records: Record<string, RecordValue>;
	/** operations returned by `listRepoOps`, or a function giving a page of them */
	ops: FakeOp[] | ((cursor: string | null) => { ops: FakeOp[]; cursor?: string });
	blobs: Map<string, () => Response>;
	/** methods whose MAC doesn't match */
	corruptMac: Set<string>;
	/** its DID document; may differ when the cache is bypassed */
	document: (noCache: boolean) => DidDocument;
	/** intercepts requests carrying a valid credential */
	intercept?: Intercept;
	/** methods called so far, without their `com.atproto.space.` prefix */
	calls: string[];
	/** requests received so far */
	requests: Request[];
	/** replaces its key for MACs */
	rotateKem(): Promise<void>;
	/** computes the head a reader would have after syncing these records */
	headOf(
		rev: Tid,
		records: Record<string, RecordValue>,
	): Promise<{ rev: Tid; state: Uint8Array<ArrayBuffer> }>;
}

export interface FakeSpace {
	reader: SpaceReader;
	authority: FakeAuthority;
	didResolver: DidDocumentResolver;
	/** cursors `listWriters` was called with */
	listCursors: (string | null)[];
	/** intercepts calls to `listWriters` */
	interceptList?: (request: Request) => Response | void;
	/** where the authority is, may differ when the cache is bypassed */
	authorityPds: (noCache: boolean) => string;
	/** adds a writer with a single record */
	addWriter(
		name: string,
		options?: Partial<Pick<FakeWriter, 'spaceRev' | 'removed' | 'rev' | 'records' | 'ops' | 'intercept'>>,
	): Promise<FakeWriter>;
}

export const cidOf = (value: RecordValue): string => {
	return CID.toString(CID.createSync(CID.CODEC_DCBOR, CBOR.encode(value)));
};

/**
 * creates an operation taking a record from one value to another
 *
 * @param rkey record key
 * @param prev value before the operation, `null` if there was none
 * @param next value after the operation, `null` if it's a deletion
 * @param rev revision it was made in
 * @returns operation, as given by `listRepoOps`
 */
export const op = (
	rkey: string,
	prev: RecordValue | null,
	next: RecordValue | null,
	rev: Tid = REVS[1],
): FakeOp => ({
	rev,
	collection: COLLECTION,
	rkey,
	cid: next !== null ? cidOf(next) : null,
	prev: prev !== null ? cidOf(prev) : null,
	...(next !== null ? { value: next } : {}),
});

const buildRepo = (repo: Did, rev: Tid, records: Record<string, RecordValue>) => {
	return writeSpaceRepoArchive({
		space: SPACE,
		repo,
		rev,
		records: Object.entries(records).map(([rkey, value]) => ({ collection: COLLECTION, rkey, value })),
	});
};

/**
 * creates a space whose authority and writers check every credential they're presented with
 *
 * @param options credential resolver options
 * @returns the space, and a reader for it
 */
export const createSpace = async (
	options?: Partial<XrpcSpaceCredentialResolverOptions>,
): Promise<FakeSpace> => {
	const authority = await createAuthority();
	const authorityKey = await authority.keypair.exportPublicKey('did');
	const writers = new Map<Did, FakeWriter>();

	const verifyCredential = async (headers: Headers, audience: Did): Promise<void> => {
		const token = parseSpaceCredentialAuth(headers.get('authorization'));
		const { payload } = await verifySpaceToken('credential', token!, {
			getSigningKey: () => authorityKey,
			sub: SPACE,
		});

		expect(headers.get('atproto-space-audience')).toBe(audience);
		await verifyCredentialPopHeaders(headers, payload.cnf.kid);
	};

	const listWriters = async (request: Request): Promise<Response> => {
		await verifyCredential(request.headers, AUTHORITY);

		const cursor = new URL(request.url).searchParams.get('cursor');
		space.listCursors.push(cursor);

		const intercepted = space.interceptList?.(request);
		if (intercepted !== undefined) {
			return intercepted;
		}

		const listed = [...writers.values()]
			.filter((writer) => cursor === null || writer.spaceRev > cursor)
			.toSorted((a, b) => (a.spaceRev < b.spaceRev ? -1 : 1));

		const repos = await Promise.all(
			listed.map(async (writer) => {
				const base = { repo: writer.did, spaceRev: writer.spaceRev };
				if (writer.removed) {
					return { $type: 'com.atproto.space.defs#repoRemoved', ...base };
				}

				const { commit } = await buildRepo(writer.did, writer.rev, writer.records);
				return {
					$type: 'com.atproto.space.defs#repoWrite',
					...base,
					repoRev: commit.rev,
					data: CBOR.toBytes(commit.data),
				};
			}),
		);

		return Response.json({ repos, cursor: listed.at(-1)?.spaceRev });
	};

	const space: FakeSpace = {
		reader: undefined!,
		authority,
		didResolver: {
			async resolve(did, resolveOptions) {
				const noCache = resolveOptions?.noCache ?? false;
				if (did === AUTHORITY) {
					return didDoc(AUTHORITY, { pds: space.authorityPds(noCache) });
				}

				return writers.get(did)!.document(noCache);
			},
		},
		listCursors: [],
		authorityPds: () => AUTHORITY_PDS,
		async addWriter(name, writerOptions) {
			const writer = await createWriter(name, verifyCredential);
			Object.assign(writer, writerOptions);
			writers.set(writer.did, writer);
			return writer;
		},
	};

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		if (url.pathname === '/xrpc/com.atproto.space.authorizeSpaceSync') {
			return await authority.fetch(input, init);
		}
		if (url.pathname === '/xrpc/com.atproto.space.listWriters') {
			return await listWriters(request);
		}

		const repo = url.searchParams.get('repo');
		const writer = [...writers.values()].find((candidate) => candidate.did === repo);
		return writer !== undefined ? await handleWriter(writer, request) : xrpcError('RepoNotFound');
	};

	const credentialResolver = new XrpcSpaceCredentialResolver({
		didResolver: space.didResolver,
		fetch,
		...options,
	});
	space.reader = new SpaceReader({
		space: SPACE,
		credentialResolver,
		didResolver: space.didResolver,
		fetch,
	});

	return space;
};

// #region writers

interface WriterInternals {
	kem: P256PrivateKeyExportable;
	verifyCredential: (headers: Headers, audience: Did) => Promise<void>;
}

const internals = new WeakMap<FakeWriter, WriterInternals>();

const createWriter = async (
	name: string,
	verifyCredential: WriterInternals['verifyCredential'],
): Promise<FakeWriter> => {
	const did: Did = `did:example:${name}`;
	const pds = `https://${name}.example`;

	const kem = await P256PrivateKeyExportable.createKeypair();
	let kemMultikey = await kem.exportPublicKey('multikey');

	const writer: FakeWriter = {
		did,
		pds,
		spaceRev: REVS[0],
		removed: false,
		rev: REVS[0],
		records: { a: { text: 'hello' } },
		ops: [],
		blobs: new Map(),
		corruptMac: new Set(),
		document: () => didDoc(did, { pds, keys: { atproto_kem: kemMultikey } }),
		calls: [],
		requests: [],
		async rotateKem() {
			const next = await P256PrivateKeyExportable.createKeypair();
			internals.get(writer)!.kem = next;
			kemMultikey = await next.exportPublicKey('multikey');
		},
		async headOf(rev, records) {
			const { state } = await buildRepo(did, rev, records);
			return { rev, state };
		},
	};

	internals.set(writer, { kem, verifyCredential });
	return writer;
};

const handleWriter = async (writer: FakeWriter, request: Request): Promise<Response> => {
	const { kem, verifyCredential } = internals.get(writer)!;
	const url = new URL(request.url);
	const method = url.pathname.split('.').at(-1)!;

	writer.calls.push(method);
	writer.requests.push(request);
	await verifyCredential(request.headers, writer.did);

	const intercepted = await writer.intercept?.(method, request);
	if (intercepted !== undefined) {
		return intercepted;
	}

	const { commit, archive } = await buildRepo(writer.did, writer.rev, writer.records);
	const wireCommit = { ...commit, data: CBOR.toBytes(commit.data) };

	const macRequest = async (profile: typeof COMMIT_MAC_PROFILE | typeof RECORD_MAC_PROFILE) => {
		const parsed = parseMacRequest(request.headers.get('accept-signature'), profile)!;
		const secret = await decapsulate(
			await kem.exportPrivateKey('raw'),
			parsed.keyShare,
			await kem.exportPublicKey('did'),
		);
		if (writer.corruptMac.has(method)) {
			secret[0]! ^= 0xff;
		}

		return { ...parsed, secret };
	};
	const commitMac = async () => {
		return (await createCommitMacHeaders(commit, await macRequest(COMMIT_MAC_PROFILE))).headers;
	};

	switch (method) {
		case 'getLatestCommit': {
			return Response.json({ commit: wireCommit }, { headers: await commitMac() });
		}
		case 'getRepo': {
			return new Response(archive, {
				headers: { 'content-type': 'application/vnd.dasl.star', ...(await commitMac()) },
			});
		}
		case 'listRepoOps': {
			const page =
				typeof writer.ops === 'function' ? writer.ops(url.searchParams.get('cursor')) : { ops: writer.ops };
			return Response.json({ commit: wireCommit, ...page }, { headers: await commitMac() });
		}
		case 'listRecords': {
			const records = Object.entries(writer.records).map(([rkey, value]) => ({
				collection: COLLECTION,
				rkey,
				cid: cidOf(value),
				value,
			}));
			return Response.json({ records });
		}
		case 'getRecord': {
			const rkey = url.searchParams.get('rkey')!;
			const value = writer.records[rkey];
			if (value === undefined) {
				return xrpcError('RecordNotFound');
			}

			const uri = `${SPACE}/${writer.did}/${COLLECTION}/${rkey}` as const;
			const cid = cidOf(value);
			const { headers } = await createRecordMacHeaders(
				uri,
				CID.fromString(cid),
				await macRequest(RECORD_MAC_PROFILE),
			);
			return Response.json({ uri, cid, value }, { headers });
		}
		case 'listBlobs': {
			return Response.json({ cids: [...writer.blobs.keys()] });
		}
		case 'getBlob': {
			return writer.blobs.get(url.searchParams.get('cid')!)?.() ?? xrpcError('BlobNotFound');
		}
	}

	return xrpcError('MethodNotImplemented', 501);
};

// #endregion
