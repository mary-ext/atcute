import type { ComAtprotoSpaceDefs } from '@atcute/atproto';
import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import { Client, ClientResponseError, type FailedClientResponse, simpleFetchHandler } from '@atcute/client';
import type { DidKeyString } from '@atcute/crypto';
import { getAtprotoKemVerificationMaterial, getPdsEndpoint } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import {
	type Did,
	type Nsid,
	type RecordKey,
	type SpaceRecordUri,
	type SpaceRef,
	type Tid,
	formatSpaceRecordUri,
	isSpaceRef,
	parseSpaceRef,
} from '@atcute/lexicons/syntax';
import { SpaceMacError, SpaceRepoVerificationError } from '@atcute/space';
import { encapsulate, p256DidKeyFromVerificationMaterial } from '@atcute/space/kem';
import { LtHash } from '@atcute/space/lthash';
import {
	COMMIT_MAC_PROFILE,
	MAC_REQUEST_HEADER,
	RECORD_MAC_PROFILE,
	type SpaceMacProfile,
	createCredentialPopHeaders,
	formatMacRequest,
	formatSpaceCredentialAuth,
	verifyCommit,
	verifyRecord,
} from '@atcute/space/mac';
import {
	SPACE_COMMIT_VERSION,
	type SpaceRepoCommit,
	type SpaceRepoReader,
	type VerifiedSpaceRepoEntry,
	readSpaceRepo,
} from '@atcute/space/repo';
import { concat, toSha256 } from '@atcute/uint8array';

import type {
	ResolveSpaceCredentialOptions,
	SpaceCredential,
	SpaceCredentialResolver,
} from './credentials.ts';
import {
	SpaceAccessDeniedError,
	SpaceBlobCidMismatchError,
	SpaceBlobTooLargeError,
	SpaceDeletedError,
	SpaceHostResolutionError,
	SpaceRepoUnavailableError,
	SpaceSuspendedError,
} from './errors.ts';
import { assertValidPdsUrl } from './internal/pds.ts';

// #region public types

/** options for constructing a {@link SpaceReader} */
export interface SpaceReaderOptions {
	/** space URI to read from */
	readonly space: SpaceRef;
	/** credential resolver used to authorize requests against the space host and writer PDSes */
	readonly credentialResolver: SpaceCredentialResolver;
	/** DID document resolver used to resolve PDS endpoints and `#atproto_kem` keys */
	readonly didResolver: DidDocumentResolver;
	/** custom `fetch` implementation used for all outbound host requests */
	readonly fetch?: typeof globalThis.fetch;
}

/** common call options for `SpaceReader` methods */
export interface SpaceReadCallOptions {
	readonly signal?: AbortSignal;
}

/** active writer entry returned by `listWriters` / `writers` */
export interface SpaceWriterEntry {
	readonly repo: Did;
	readonly repoRev: Tid;
	readonly data: Uint8Array;
	readonly spaceRev: Tid;
}

/** removed writer entry returned by `listWriters` / `writers` */
export interface SpaceWriterRemoval {
	readonly repo: Did;
	readonly spaceRev: Tid;
}

/** discriminated writer update from a single `listWriters` page */
export type SpaceWriterUpdate =
	| ({ readonly type: 'write' } & SpaceWriterEntry)
	| ({ readonly type: 'removed' } & SpaceWriterRemoval);

/** a single record entry returned by `listRecords` */
export interface SpaceRecordListEntry<T = Record<string, unknown>> {
	readonly collection: Nsid;
	readonly rkey: RecordKey;
	readonly cid: string;
	readonly value?: T;
}

/** a single operation entry returned by `listRepoOps` */
export interface SpaceRepoOpEntry {
	readonly rev: Tid;
	readonly collection: Nsid;
	readonly rkey: RecordKey;
	readonly cid: string | null;
	readonly prev: string | null;
	readonly value?: unknown;
}

/** verified record returned by `getRecord` */
export interface VerifiedSpaceRecord<T = Record<string, unknown>> {
	readonly uri: SpaceRecordUri;
	readonly cid: string;
	readonly value: T;
}

/** local sync checkpoint passed to {@link SpaceReader.pullRepo} */
export interface PullRepoCheckpoint {
	readonly rev: Tid;
	/** persisted 2048-byte `LtHash` state */
	readonly state: Uint8Array;
}

/** result of {@link SpaceReader.pullRepo} */
export type PullRepoResult =
	| {
			readonly mode: 'unchanged';
			readonly commit: SpaceRepoCommit;
			readonly state: Uint8Array<ArrayBuffer>;
	  }
	| {
			readonly mode: 'incremental';
			readonly commit: SpaceRepoCommit;
			readonly state: Uint8Array<ArrayBuffer>;
			readonly ops: SpaceRepoOpEntry[];
	  }
	| {
			readonly mode: 'full';
			readonly commit: SpaceRepoCommit;
			readonly state: Uint8Array<ArrayBuffer>;
			readonly records: VerifiedSpaceRepoEntry[];
	  };

/** streaming blob response returned by {@link SpaceReader.getBlobStream} */
export interface SpaceBlobStream {
	readonly stream: ReadableStream<Uint8Array>;
	readonly contentType?: string;
	readonly contentLength?: number;
}

/** options for {@link SpaceReader.getBlob} */
export interface GetSpaceBlobOptions extends SpaceReadCallOptions {
	/** abort and throw {@link SpaceBlobTooLargeError} if the blob exceeds this byte size */
	readonly maxBytes?: number;
	/**
	 * verify the fetched bytes against the requested CID's SHA-256 digest
	 *
	 * @default true
	 */
	readonly verifyCid?: boolean;
}

// #endregion

// #region helpers

type HostRole = 'authority' | 'writer';

const CREDENTIAL_RETRY_ERRORS = new Set([
	'CredentialRevoked',
	'JwtExpired',
	'InvalidCredential',
	'BadSpaceSignature',
	'BadSpaceAudience',
	'SpaceDeleted',
]);

const isCredentialRetryError = (err: unknown, role: HostRole): boolean => {
	if (!(err instanceof ClientResponseError)) {
		return false;
	}
	if (err.status === 401 || CREDENTIAL_RETRY_ERRORS.has(err.error ?? '')) {
		return true;
	}
	if (role === 'authority' && (err.error === 'SpaceNotFound' || err.error === 'RepoDeactivated')) {
		return true;
	}

	return false;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
};

const decodeWireCommit = (wire: ComAtprotoSpaceDefs.Commit): SpaceRepoCommit => {
	if (wire.ver !== SPACE_COMMIT_VERSION) {
		throw new SpaceRepoVerificationError(`unsupported commit version: ${wire.ver}`);
	}

	return {
		ver: SPACE_COMMIT_VERSION,
		space: wire.space,
		repo: wire.repo,
		rev: wire.rev,
		data: CBOR.fromBytes(wire.data),
	};
};

const verifyOpValueCid = (op: SpaceRepoOpEntry): void => {
	if (op.cid === null || op.value === undefined) {
		return;
	}

	if (!isPlainObject(op.value)) {
		throw new SpaceRepoVerificationError(`op value for ${op.collection}/${op.rkey} is not a record object`);
	}

	let expectedCid: CID.Cid;
	try {
		expectedCid = CID.fromString(op.cid);
	} catch (cause) {
		throw new SpaceRepoVerificationError(`invalid op cid: ${op.cid}`, { cause });
	}
	if (expectedCid.codec !== CID.CODEC_DCBOR) {
		throw new SpaceRepoVerificationError(`invalid op cid: ${op.cid}`);
	}

	let actualCid: CID.Cid;
	try {
		actualCid = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(op.value));
	} catch (cause) {
		throw new SpaceRepoVerificationError(`invalid op value for ${op.collection}/${op.rkey}`, { cause });
	}
	if (!CID.equals(actualCid, expectedCid)) {
		throw new SpaceRepoVerificationError(`op value for ${op.collection}/${op.rkey} does not match its cid`);
	}
};

// RFC 9421 PoP headers cover only `authorization` and `atproto-space-audience`, so they can be
// safely reused per (credential, audience) for the lifetime of the credential object.
const popHeaderCache = new WeakMap<SpaceCredential, Map<Did, Promise<Record<string, string>>>>();

const getCredentialPopHeaders = (cred: SpaceCredential, audience: Did): Promise<Record<string, string>> => {
	let byAudience = popHeaderCache.get(cred);
	if (byAudience === undefined) {
		byAudience = new Map();
		popHeaderCache.set(cred, byAudience);
	}

	let cached = byAudience.get(audience);
	if (cached === undefined) {
		cached = createCredentialPopHeaders({
			authorization: formatSpaceCredentialAuth(cred.token),
			audience,
			keypair: cred.keypair,
		}).then(
			({ headers }) => headers,
			(err) => {
				byAudience.delete(audience);
				throw err;
			},
		);
		byAudience.set(audience, cached);
	}

	return cached;
};

// #endregion

/** verified cross-PDS reader for an AT Protocol space. */
export class SpaceReader {
	readonly space: SpaceRef;
	readonly spaceDid: Did;

	readonly #credentialResolver: SpaceCredentialResolver;
	readonly #didResolver: DidDocumentResolver;
	readonly #fetch: typeof globalThis.fetch;

	/**
	 * creates a new space reader.
	 *
	 * @param options space ref, credential resolver, DID document resolver, and optional custom `fetch`
	 * @throws {TypeError} if `options.space` is not a valid space ref
	 */
	constructor(options: SpaceReaderOptions) {
		if (!isSpaceRef(options.space)) {
			throw new TypeError(`invalid space ref: ${options.space}`);
		}

		const { spaceDid } = parseSpaceRef(options.space);
		this.space = options.space;
		this.spaceDid = spaceDid;
		this.#credentialResolver = options.credentialResolver;
		this.#didResolver = options.didResolver;
		this.#fetch = options.fetch ?? globalThis.fetch;
	}

	/**
	 * obtains the space credential for this space.
	 *
	 * @param options additional options
	 * @returns active space credential
	 */
	authorize(options?: ResolveSpaceCredentialOptions): Promise<SpaceCredential> {
		return this.#credentialResolver.resolve(this.space, options);
	}

	/**
	 * fetches a single page of writers from the space host.
	 *
	 * @param options additional options
	 * @returns a page of writer updates
	 */
	async listWriters(
		options?: SpaceReadCallOptions & { cursor?: string; limit?: number },
	): Promise<{ repos: SpaceWriterUpdate[]; cursor?: string }> {
		const res = await this.#withCredentialRetry(
			this.spaceDid,
			'authority',
			options?.signal,
			(client, headers) => {
				return client.get('com.atproto.space.listWriters', {
					signal: options?.signal,
					headers,
					params: {
						space: this.space,
						cursor: options?.cursor,
						limit: options?.limit,
					},
				});
			},
		);

		const repos: SpaceWriterUpdate[] = [];
		for (const entry of res.data.repos) {
			if (entry.$type === 'com.atproto.space.defs#repoWrite') {
				repos.push({
					type: 'write',
					repo: entry.repo,
					repoRev: entry.repoRev,
					data: CBOR.fromBytes(entry.data),
					spaceRev: entry.spaceRev,
				});
			} else if (entry.$type === 'com.atproto.space.defs#repoRemoved') {
				repos.push({
					type: 'removed',
					repo: entry.repo,
					spaceRev: entry.spaceRev,
				});
			}
		}

		return {
			repos,
			cursor: res.data.cursor,
		};
	}

	/**
	 * fetches a full list of writers from the space host.
	 *
	 * @param options additional options
	 * @returns a list of active writers, removed writers, and the rev observed
	 */
	async writers(
		options?: SpaceReadCallOptions & { since?: Tid; limit?: number },
	): Promise<{ writers: SpaceWriterEntry[]; removed: SpaceWriterRemoval[]; spaceRev?: Tid }> {
		const active = new Map<Did, SpaceWriterEntry>();
		const removed = new Map<Did, SpaceWriterRemoval>();
		const seenCursors = new Set<string>();

		let cursor: string | undefined = options?.since;
		if (cursor !== undefined) {
			seenCursors.add(cursor);
		}

		let maxSpaceRev: Tid | undefined;

		while (true) {
			const page = await this.listWriters({
				signal: options?.signal,
				cursor,
				limit: options?.limit,
			});

			for (const entry of page.repos) {
				if (maxSpaceRev === undefined || entry.spaceRev > maxSpaceRev) {
					maxSpaceRev = entry.spaceRev;
				}

				if (entry.type === 'write') {
					removed.delete(entry.repo);
					active.set(entry.repo, {
						repo: entry.repo,
						repoRev: entry.repoRev,
						data: entry.data,
						spaceRev: entry.spaceRev,
					});
				} else {
					active.delete(entry.repo);
					removed.set(entry.repo, {
						repo: entry.repo,
						spaceRev: entry.spaceRev,
					});
				}
			}

			if (page.cursor === undefined || page.repos.length === 0 || seenCursors.has(page.cursor)) {
				break;
			}
			seenCursors.add(page.cursor);
			cursor = page.cursor;
		}

		return {
			writers: [...active.values()],
			removed: [...removed.values()],
			spaceRev: maxSpaceRev,
		};
	}

	/**
	 * lists records from a writer's space repository.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a page of records
	 */
	async listRecords<T = Record<string, unknown>>(
		repo: Did,
		options?: SpaceReadCallOptions & {
			collection?: Nsid;
			cursor?: string;
			limit?: number;
			excludeValues?: boolean;
		},
	): Promise<{ records: SpaceRecordListEntry<T>[]; cursor?: string }> {
		const res = await this.#withCredentialRetry(repo, 'writer', options?.signal, (client, headers) => {
			return client.get('com.atproto.space.listRecords', {
				signal: options?.signal,
				headers,
				params: {
					space: this.space,
					repo,
					collection: options?.collection,
					cursor: options?.cursor,
					limit: options?.limit,
					excludeValues: options?.excludeValues,
				},
			});
		});

		const records: SpaceRecordListEntry<T>[] = res.data.records.map((rec) => ({
			collection: rec.collection,
			rkey: rec.rkey,
			cid: rec.cid,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- caller-supplied generic record type `T`
			value: rec.value as T | undefined,
		}));

		return {
			records,
			cursor: res.data.cursor,
		};
	}

	/**
	 * fetches a single record from a writer's PDS.
	 *
	 * @param repo writer DID
	 * @param collection record collection NSID
	 * @param rkey record key
	 * @param options additional options
	 * @returns the record, if found
	 */
	async getRecord<T = Record<string, unknown>>(
		repo: Did,
		collection: Nsid,
		rkey: RecordKey,
		options?: SpaceReadCallOptions,
	): Promise<VerifiedSpaceRecord<T> | null> {
		const uri = formatSpaceRecordUri(this.space, repo, collection, rkey);

		return this.#withMacRetry(repo, RECORD_MAC_PROFILE, options?.signal, async (request) => {
			let res: {
				headers: Headers;
				data: { cid: string; uri: string; value: unknown };
				keyShare: DidKeyString;
				secret: Uint8Array<ArrayBuffer>;
			};
			try {
				res = await request((client, headers) => {
					return client.get('com.atproto.space.getRecord', {
						signal: options?.signal,
						headers,
						params: { space: this.space, repo, collection, rkey },
					});
				});
			} catch (err) {
				if (err instanceof ClientResponseError && err.error === 'RecordNotFound') {
					return null;
				}
				throw err;
			}

			if (!isPlainObject(res.data.value)) {
				throw new SpaceRepoVerificationError(`record value at ${uri} is not an object`);
			}

			await verifyRecord(
				{ uri: res.data.uri, cid: res.data.cid, value: res.data.value },
				{ uri, headers: res.headers, keyShare: res.keyShare, secret: res.secret },
			);

			return {
				uri,
				cid: res.data.cid,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- caller-supplied generic record type `T`
				value: res.data.value as T,
			};
		});
	}

	/**
	 * fetches the latest commit in a writer's repo.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a repository commit
	 */
	async getLatestCommit(repo: Did, options?: SpaceReadCallOptions): Promise<SpaceRepoCommit> {
		return this.#withMacRetry(repo, COMMIT_MAC_PROFILE, options?.signal, async (request) => {
			const res = await request((client, headers) => {
				return client.get('com.atproto.space.getLatestCommit', {
					signal: options?.signal,
					headers,
					params: { space: this.space, repo },
				});
			});

			const commit = decodeWireCommit(res.data.commit);
			await verifyCommit(commit, {
				space: this.space,
				repo,
				headers: res.headers,
				keyShare: res.keyShare,
				secret: res.secret,
			});

			return commit;
		});
	}

	/**
	 * fetches a single page of repository operations.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a page of operations
	 */
	async listRepoOps(
		repo: Did,
		options?: SpaceReadCallOptions & {
			since?: Tid;
			cursor?: string;
			limit?: number;
			excludeValues?: boolean;
		},
	): Promise<{ commit: SpaceRepoCommit; ops: SpaceRepoOpEntry[]; cursor?: string }> {
		return this.#withMacRetry(repo, COMMIT_MAC_PROFILE, options?.signal, async (request) => {
			const res = await request((client, headers) =>
				client.get('com.atproto.space.listRepoOps', {
					signal: options?.signal,
					headers,
					params: {
						space: this.space,
						repo,
						since: options?.since,
						cursor: options?.cursor,
						limit: options?.limit,
						excludeValues: options?.excludeValues,
					},
				}),
			);

			const commit = decodeWireCommit(res.data.commit);
			await verifyCommit(commit, {
				space: this.space,
				repo,
				headers: res.headers,
				keyShare: res.keyShare,
				secret: res.secret,
			});

			const ops: SpaceRepoOpEntry[] = res.data.ops.map((op) => ({
				rev: op.rev,
				collection: op.collection,
				rkey: op.rkey,
				cid: op.cid,
				prev: op.prev,
				value: op.value,
			}));

			return {
				commit,
				ops,
				cursor: res.data.cursor,
			};
		});
	}

	/**
	 * streams a writer's full space repository archive.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a streaming repository reader
	 */
	async getRepoStream(repo: Did, options?: SpaceReadCallOptions): Promise<SpaceRepoReader> {
		return this.#withMacRetry(repo, COMMIT_MAC_PROFILE, options?.signal, async (request) => {
			const res = await request((client, headers) =>
				client.get('com.atproto.space.getRepo', {
					signal: options?.signal,
					headers,
					params: { space: this.space, repo },
					as: 'stream',
				}),
			);

			const reader = await readSpaceRepo(res.data, { space: this.space, repo });
			try {
				await verifyCommit(reader.commit, {
					space: this.space,
					repo,
					headers: res.headers,
					keyShare: res.keyShare,
					secret: res.secret,
				});
				return reader;
			} catch (err) {
				await reader.dispose();
				throw err;
			}
		});
	}

	/**
	 * fetches a writer's full space repository archive.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a repository archive
	 */
	async getRepo(
		repo: Did,
		options?: SpaceReadCallOptions,
	): Promise<{
		commit: SpaceRepoCommit;
		state: Uint8Array<ArrayBuffer>;
		records: VerifiedSpaceRepoEntry[];
	}> {
		const reader = await this.getRepoStream(repo, options);
		const records: VerifiedSpaceRepoEntry[] = [];

		try {
			for await (const rec of reader.records) {
				records.push(rec);
			}
			return {
				commit: reader.commit,
				state: reader.lthash().state(),
				records,
			};
		} finally {
			await reader.dispose();
		}
	}

	/**
	 * syncs a writer's space repository.
	 *
	 * @param repo writer DID
	 * @param checkpoint optional checkpoint
	 * @param options additional options
	 * @returns the sync result
	 * @throws {SpaceRepoVerificationError} if an op's value does not match its CID or the repo rolled back
	 */
	async pullRepo(
		repo: Did,
		checkpoint?: PullRepoCheckpoint,
		options?: SpaceReadCallOptions & { excludeValues?: boolean; limit?: number },
	): Promise<PullRepoResult | null> {
		if (checkpoint !== undefined) {
			const allOps: SpaceRepoOpEntry[] = [];
			let cursor: string | undefined;
			let commit: SpaceRepoCommit | undefined;
			let prevOpRev: Tid | undefined;
			let validOrder = true;

			while (true) {
				let page: { commit: SpaceRepoCommit; ops: SpaceRepoOpEntry[]; cursor?: string };
				try {
					page = await this.listRepoOps(repo, {
						signal: options?.signal,
						since: checkpoint.rev,
						cursor,
						limit: options?.limit,
						excludeValues: options?.excludeValues,
					});
				} catch (err) {
					if (err instanceof SpaceRepoUnavailableError && err.reason === 'not-found') {
						return null;
					}
					throw err;
				}

				commit = page.commit;
				if (commit.rev < checkpoint.rev) {
					throw new SpaceRepoVerificationError(
						`repo commit rev rolled back from ${checkpoint.rev} to ${commit.rev}`,
					);
				}
				for (const op of page.ops) {
					if (op.rev <= checkpoint.rev || (prevOpRev !== undefined && op.rev < prevOpRev)) {
						validOrder = false;
						break;
					}
					prevOpRev = op.rev;
					verifyOpValueCid(op);
					allOps.push(op);
				}

				if (!validOrder || page.cursor === undefined || page.cursor === cursor || page.ops.length === 0) {
					break;
				}
				cursor = page.cursor;
			}

			if (validOrder && commit !== undefined) {
				const lthash = LtHash.fromState(checkpoint.state).applyOps(allOps);
				if (lthash.matchesDigest(commit.data)) {
					if (allOps.length === 0 && commit.rev === checkpoint.rev) {
						return { mode: 'unchanged', commit, state: lthash.state() };
					}

					if (options?.excludeValues !== true) {
						// when multiple ops in a window touch the same record, the host may omit `value`;
						// backfill the final live op per record path via verified `getRecord`.
						const lastOpIndexByPath = new Map<string, number>();
						for (let i = 0; i < allOps.length; i++) {
							const op = allOps[i]!;
							lastOpIndexByPath.set(`${op.collection}/${op.rkey}`, i);
						}

						let backfilled = true;
						const resolvedOps = allOps.slice();
						for (const idx of lastOpIndexByPath.values()) {
							const op = resolvedOps[idx]!;
							if (op.cid !== null && op.value === undefined) {
								const rec = await this.getRecord(repo, op.collection, op.rkey, {
									signal: options?.signal,
								});
								if (rec === null || rec.cid !== op.cid) {
									backfilled = false;
									break;
								}
								resolvedOps[idx] = { ...op, value: rec.value };
							}
						}

						if (backfilled) {
							return { mode: 'incremental', commit, state: lthash.state(), ops: resolvedOps };
						}
					} else {
						return { mode: 'incremental', commit, state: lthash.state(), ops: allOps };
					}
				}
			}
		}

		let full: {
			commit: SpaceRepoCommit;
			state: Uint8Array<ArrayBuffer>;
			records: VerifiedSpaceRepoEntry[];
		};
		try {
			full = await this.getRepo(repo, options);
		} catch (err) {
			if (err instanceof SpaceRepoUnavailableError && err.reason === 'not-found') {
				return null;
			}
			throw err;
		}

		if (checkpoint !== undefined && full.commit.rev < checkpoint.rev) {
			throw new SpaceRepoVerificationError(
				`repo commit rev rolled back from ${checkpoint.rev} to ${full.commit.rev}`,
			);
		}

		return {
			mode: 'full',
			commit: full.commit,
			state: full.state,
			records: full.records,
		};
	}

	/**
	 * streams a blob from a writer's PDS.
	 *
	 * @param repo writer DID
	 * @param cid blob CID string
	 * @param options additional options
	 * @returns blob byte stream and metadata, or `null` if `BlobNotFound`
	 */
	async getBlobStream(
		repo: Did,
		cid: string,
		options?: SpaceReadCallOptions,
	): Promise<SpaceBlobStream | null> {
		let res: { headers: Headers; data: ReadableStream<Uint8Array> };
		try {
			res = await this.#withCredentialRetry(repo, 'writer', options?.signal, (client, headers) => {
				return client.get('com.atproto.space.getBlob', {
					signal: options?.signal,
					headers,
					params: { space: this.space, repo, cid },
					as: 'stream',
				});
			});
		} catch (err) {
			if (err instanceof ClientResponseError && err.error === 'BlobNotFound') {
				return null;
			}
			throw err;
		}

		const contentType = res.headers.get('content-type') ?? undefined;
		const rawLen = res.headers.get('content-length');
		const parsedLen = rawLen !== null ? Number(rawLen) : Number.NaN;
		const contentLength = Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : undefined;

		return {
			stream: res.data,
			contentType,
			contentLength,
		};
	}

	/**
	 * fetches a blob from a writer's PDS.
	 *
	 * @param repo writer DID
	 * @param cid blob CID string
	 * @param options additional options
	 * @returns blob bytes and optional content type, or `null` if `BlobNotFound`
	 * @throws {SpaceBlobTooLargeError} if the blob exceeds `maxBytes`
	 * @throws {SpaceBlobCidMismatchError} if `verifyCid` is enabled and the bytes do not match `cid`
	 */
	async getBlob(
		repo: Did,
		cid: string,
		options?: GetSpaceBlobOptions,
	): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType?: string } | null> {
		const res = await this.getBlobStream(repo, cid, options);
		if (res === null) {
			return null;
		}

		const maxBytes = options?.maxBytes;
		if (maxBytes !== undefined && res.contentLength !== undefined && res.contentLength > maxBytes) {
			await res.stream.cancel().catch(() => {});
			throw new SpaceBlobTooLargeError(maxBytes);
		}

		const chunks: Uint8Array[] = [];
		let total = 0;
		const reader = res.stream.getReader();

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}

				total += value.byteLength;

				if (maxBytes !== undefined && total > maxBytes) {
					await reader.cancel().catch(() => {});
					throw new SpaceBlobTooLargeError(maxBytes);
				}

				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}

		const bytes = concat(chunks, total);

		if (options?.verifyCid !== false) {
			let expected: CID.Cid;
			try {
				expected = CID.fromString(cid);
			} catch {
				throw new SpaceBlobCidMismatchError(cid);
			}

			const digest = await toSha256(bytes);
			const actual = CID.fromDigest(
				expected.codec === CID.CODEC_DCBOR ? CID.CODEC_DCBOR : CID.CODEC_RAW,
				digest,
			);

			if (!CID.equals(actual, expected)) {
				throw new SpaceBlobCidMismatchError(cid);
			}
		}

		return {
			bytes,
			contentType: res.contentType,
		};
	}

	/**
	 * lists blob CIDs referenced by a writer's space repository.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns blob CID strings and optional pagination cursor
	 */
	async listBlobs(
		repo: Did,
		options?: SpaceReadCallOptions & { cursor?: string; limit?: number },
	): Promise<{ cids: string[]; cursor?: string }> {
		const res = await this.#withCredentialRetry(repo, 'writer', options?.signal, (client, headers) => {
			return client.get('com.atproto.space.listBlobs', {
				signal: options?.signal,
				headers,
				params: {
					space: this.space,
					repo,
					cursor: options?.cursor,
					limit: options?.limit,
				},
			});
		});

		return {
			cids: res.data.cids,
			cursor: res.data.cursor,
		};
	}

	// #region internal transport & retry helpers

	async #resolvePds(did: Did, signal?: AbortSignal, noCache?: boolean): Promise<string> {
		const doc = await this.#didResolver.resolve(did, { signal, noCache });
		const pds = getPdsEndpoint(doc);
		if (!pds) {
			throw new SpaceHostResolutionError(`DID document for ${did} has no #atproto_pds endpoint`);
		}

		return assertValidPdsUrl(pds, did);
	}

	async #resolveKemKey(did: Did, signal?: AbortSignal, noCache?: boolean): Promise<DidKeyString> {
		let doc = await this.#didResolver.resolve(did, { signal, noCache });
		let material = getAtprotoKemVerificationMaterial(doc);
		if (!material && noCache !== true) {
			doc = await this.#didResolver.resolve(did, { signal, noCache: true });
			material = getAtprotoKemVerificationMaterial(doc);
		}
		if (!material) {
			throw new SpaceHostResolutionError(`DID document for ${did} has no #atproto_kem key`);
		}

		try {
			return p256DidKeyFromVerificationMaterial(material);
		} catch (cause) {
			throw new SpaceHostResolutionError(`invalid #atproto_kem key for ${did}`, { cause });
		}
	}

	#classifyHostError(err: unknown, audience: Did, role: HostRole): unknown {
		if (!(err instanceof ClientResponseError)) {
			return err;
		}

		if (role === 'authority') {
			switch (err.error) {
				case 'SpaceDeleted': {
					this.#credentialResolver.evict?.(this.space);
					return new SpaceDeletedError(this.space, { cause: err });
				}
				case 'SpaceNotFound': {
					this.#credentialResolver.evict?.(this.space);
					return new SpaceAccessDeniedError(this.space, 'not-found', { cause: err });
				}
				case 'RepoTakendown': {
					return new SpaceSuspendedError(this.space, 'takendown', { cause: err });
				}
				case 'RepoDeactivated': {
					return new SpaceSuspendedError(this.space, 'deactivated', { cause: err });
				}
				case 'RepoSuspended': {
					return new SpaceSuspendedError(this.space, 'suspended', { cause: err });
				}
			}
		} else {
			switch (err.error) {
				case 'RepoNotFound':
				case 'SpaceNotFound': {
					return new SpaceRepoUnavailableError(audience, 'not-found', { cause: err });
				}
				case 'RepoTakendown': {
					return new SpaceRepoUnavailableError(audience, 'takendown', { cause: err });
				}
				case 'RepoDeactivated': {
					return new SpaceRepoUnavailableError(audience, 'deactivated', { cause: err });
				}
				case 'RepoSuspended': {
					return new SpaceRepoUnavailableError(audience, 'suspended', { cause: err });
				}
			}
		}

		return err;
	}

	async #withCredentialRetry<R extends { ok: true }>(
		audience: Did,
		role: HostRole,
		signal: AbortSignal | undefined,
		run: (client: Client, authHeaders: Record<string, string>) => Promise<R | FailedClientResponse>,
	): Promise<R> {
		const execute = async (noCache: boolean): Promise<R> => {
			const [pds, cred] = await Promise.all([
				this.#resolvePds(audience, signal, noCache),
				this.#credentialResolver.resolve(this.space, { signal, noCache }),
			]);

			const headers = await getCredentialPopHeaders(cred, audience);
			const client = new Client({ handler: simpleFetchHandler({ service: pds, fetch: this.#fetch }) });

			const response = await run(client, headers);
			if (!response.ok) {
				throw new ClientResponseError(response);
			}

			return response;
		};

		try {
			return await execute(false);
		} catch (err) {
			if (!isCredentialRetryError(err, role)) {
				throw this.#classifyHostError(err, audience, role);
			}

			this.#credentialResolver.evict?.(this.space);
			try {
				return await execute(true);
			} catch (retryErr) {
				throw this.#classifyHostError(retryErr, audience, role);
			}
		}
	}

	async #withMacRetry<T>(
		repo: Did,
		profile: SpaceMacProfile,
		signal: AbortSignal | undefined,
		run: (
			request: <R>(
				send: (
					client: Client,
					headers: Record<string, string>,
				) => Promise<{ ok: true; status: number; headers: Headers; data: R } | FailedClientResponse>,
			) => Promise<{
				ok: true;
				status: number;
				headers: Headers;
				data: R;
				keyShare: DidKeyString;
				secret: Uint8Array<ArrayBuffer>;
			}>,
		) => Promise<T>,
	): Promise<T> {
		const runWithKemKey = (kemKey: DidKeyString): Promise<T> => {
			return run((send) => {
				return this.#withCredentialRetry(repo, 'writer', signal, async (client, authHeaders) => {
					const { keyShare, secret } = await encapsulate(kemKey);
					const res = await send(client, {
						...authHeaders,
						[MAC_REQUEST_HEADER]: formatMacRequest(profile, keyShare),
					});
					if (!res.ok) {
						return res;
					}

					return { ...res, keyShare, secret };
				});
			});
		};

		const firstKemKey = await this.#resolveKemKey(repo, signal, false);
		try {
			return await runWithKemKey(firstKemKey);
		} catch (err) {
			if (!(err instanceof SpaceMacError)) {
				throw err;
			}

			// the writer's #atproto_kem key may have rotated since it was cached
			const freshKemKey = await this.#resolveKemKey(repo, signal, true);
			if (freshKemKey === firstKemKey) {
				throw err;
			}
			return await runWithKemKey(freshKemKey);
		}
	}

	// #endregion
}
