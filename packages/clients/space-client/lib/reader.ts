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
import { encapsulateSpaceMacKey, p256DidKeyFromVerificationMaterial } from '@atcute/space/kem';
import { LtHash } from '@atcute/space/lthash';
import {
	COMMIT_MAC_PROFILE,
	MAC_REQUEST_HEADER,
	RECORD_MAC_PROFILE,
	type SpaceMacProfile,
	createCredentialPopHeaders,
	formatAcceptSignatureHeader,
	formatSpaceCredentialAuth,
	verifyCommit,
	verifyRecord,
} from '@atcute/space/mac';
import {
	SPACE_COMMIT_VERSION,
	type SpaceRepoCommit,
	type StreamedSpaceRepoReader,
	type VerifiedSpaceRepoEntry,
	readVerifiedSpaceRepoStream,
} from '@atcute/space/repo';
import { concat, toSha256 } from '@atcute/uint8array';

import type { SpaceCredential, SpaceCredentialProvider } from './credentials.ts';
import { SpaceBlobCidMismatchError, SpaceBlobTooLargeError, SpaceHostResolutionError } from './errors.ts';

// #region public types

/** options for constructing a {@link SpaceReader} */
export interface SpaceReaderOptions {
	/** space URI to read (`at:space/{spaceDid}/{spaceType}/{skey}`) */
	readonly space: SpaceRef;
	/** credential provider used to authorize requests against the space host and writer PDSes */
	readonly credentialProvider: SpaceCredentialProvider;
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

const CREDENTIAL_RETRY_ERRORS = new Set(['CredentialRevoked', 'JwtExpired']);

const isCredentialRetryError = (err: unknown): boolean => {
	return err instanceof ClientResponseError && CREDENTIAL_RETRY_ERRORS.has(err.error ?? '');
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

// #endregion

/**
 * verified cross-PDS reader for an AT Protocol space.
 *
 * routes space-level queries (`listWriters`) to the authority's PDS and repo-level queries (`getRecord`,
 * `getLatestCommit`, `listRepoOps`, `getRepo`, `getBlob`) to each writer's PDS, signing every request with
 * `Atproto-Space-Credential` proof-of-possession and verifying response MACs, CIDs, and `LtHash` digests.
 */
export class SpaceReader {
	readonly space: SpaceRef;
	readonly spaceDid: Did;

	readonly #credentialProvider: SpaceCredentialProvider;
	readonly #didResolver: DidDocumentResolver;
	readonly #fetch: typeof globalThis.fetch;

	/**
	 * creates a new `SpaceReader` for `options.space`.
	 *
	 * @param options space URI, credential provider, DID document resolver, and optional custom `fetch`
	 * @throws {TypeError} if `options.space` is not a valid `SpaceRef`
	 */
	constructor(options: SpaceReaderOptions) {
		if (!isSpaceRef(options.space)) {
			throw new TypeError(`invalid space ref: ${options.space}`);
		}

		const { spaceDid } = parseSpaceRef(options.space);
		this.space = options.space;
		this.spaceDid = spaceDid;
		this.#credentialProvider = options.credentialProvider;
		this.#didResolver = options.didResolver;
		this.#fetch = options.fetch ?? globalThis.fetch;
	}

	/**
	 * eagerly obtains (or refreshes) the space credential for this space.
	 *
	 * @param options optional abort signal and `forceRefresh` flag
	 * @returns active space credential
	 */
	authorize(options?: { signal?: AbortSignal; forceRefresh?: boolean }): Promise<SpaceCredential> {
		return this.#credentialProvider.getCredential(this.space, options);
	}

	/**
	 * fetches a single page of writers from the space host (`com.atproto.space.listWriters`).
	 *
	 * @param options optional `cursor`, `limit`, and `signal`
	 * @returns writer updates and optional pagination cursor
	 */
	async listWriters(
		options?: SpaceReadCallOptions & { cursor?: string; limit?: number },
	): Promise<{ repos: SpaceWriterUpdate[]; cursor?: string }> {
		const res = await this.#withCredentialRetry(this.spaceDid, options?.signal, (client, headers) =>
			client.get('com.atproto.space.listWriters', {
				signal: options?.signal,
				headers,
				params: {
					space: this.space,
					...(options?.cursor !== undefined ? { cursor: options.cursor } : undefined),
					...(options?.limit !== undefined ? { limit: options.limit } : undefined),
				},
			}),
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
			...(res.data.cursor !== undefined ? { cursor: res.data.cursor } : undefined),
		};
	}

	/**
	 * paginates `listWriters` to completion and deduplicates entries by repo DID (last update wins).
	 *
	 * @param options optional starting `cursor`, page `limit`, and `signal`
	 * @returns active writers, removed writers, and final cursor if any
	 */
	async writers(
		options?: SpaceReadCallOptions & { cursor?: string; limit?: number },
	): Promise<{ writers: SpaceWriterEntry[]; removed: SpaceWriterRemoval[]; cursor?: string }> {
		const active = new Map<Did, SpaceWriterEntry>();
		const removed = new Map<Did, SpaceWriterRemoval>();

		let cursor = options?.cursor;
		let lastCursor: string | undefined;

		while (true) {
			const page = await this.listWriters({
				signal: options?.signal,
				cursor,
				limit: options?.limit,
			});

			for (const entry of page.repos) {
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

			if (page.cursor === undefined) {
				break;
			}
			lastCursor = page.cursor;
			cursor = page.cursor;
		}

		return {
			writers: [...active.values()],
			removed: [...removed.values()],
			...(lastCursor !== undefined ? { cursor: lastCursor } : undefined),
		};
	}

	/**
	 * fetches and verifies a single record from a writer's PDS (`com.atproto.space.getRecord`). verifies both
	 * the RFC 9421 record MAC and that the record encodes to its claimed CID.
	 *
	 * @param repo writer DID
	 * @param collection record collection NSID
	 * @param rkey record key
	 * @param options optional abort signal
	 * @returns verified record, or `null` if the host reports `RecordNotFound`
	 */
	async getRecord<T = Record<string, unknown>>(
		repo: Did,
		collection: Nsid,
		rkey: RecordKey,
		options?: SpaceReadCallOptions,
	): Promise<VerifiedSpaceRecord<T> | null> {
		const uri = formatSpaceRecordUri(this.space, repo, collection, rkey);

		return this.#withMacRetry(repo, RECORD_MAC_PROFILE, options?.signal, async (mac) => {
			let res: { headers: Headers; data: { cid: string; uri: string; value: unknown } };
			try {
				res = await this.#withCredentialRetry(repo, options?.signal, (client, headers) =>
					client.get('com.atproto.space.getRecord', {
						signal: options?.signal,
						headers: { ...headers, ...mac.headers },
						params: { space: this.space, repo, collection, rkey },
					}),
				);
			} catch (err) {
				if (err instanceof ClientResponseError && err.error === 'RecordNotFound') {
					return null;
				}
				throw err;
			}

			if (!isPlainObject(res.data.value)) {
				throw new SpaceRepoVerificationError(`record value at ${uri} is not an object`);
			}

			const verified = await verifyRecord(
				{ uri: res.data.uri, cid: res.data.cid, value: res.data.value },
				{ uri, headers: res.headers, keyShare: mac.keyShare, secret: mac.secret },
			);
			if (!verified.ok) {
				throw verified.error;
			}

			return {
				uri,
				cid: res.data.cid,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- caller-supplied generic record type `T`
				value: res.data.value as T,
			};
		});
	}

	/**
	 * fetches and MAC-verifies the latest commit for a writer's repo (`com.atproto.space.getLatestCommit`).
	 *
	 * @param repo writer DID
	 * @param options optional abort signal
	 * @returns verified space repository commit
	 */
	async getLatestCommit(repo: Did, options?: SpaceReadCallOptions): Promise<SpaceRepoCommit> {
		return this.#withMacRetry(repo, COMMIT_MAC_PROFILE, options?.signal, async (mac) => {
			const res = await this.#withCredentialRetry(repo, options?.signal, (client, headers) =>
				client.get('com.atproto.space.getLatestCommit', {
					signal: options?.signal,
					headers: { ...headers, ...mac.headers },
					params: { space: this.space, repo },
				}),
			);

			const commit = decodeWireCommit(res.data.commit);
			const verified = await verifyCommit(commit, {
				space: this.space,
				repo,
				headers: res.headers,
				keyShare: mac.keyShare,
				secret: mac.secret,
			});
			if (!verified.ok) {
				throw verified.error;
			}

			return commit;
		});
	}

	/**
	 * fetches a single MAC-verified page of repository operations (`com.atproto.space.listRepoOps`).
	 *
	 * @param repo writer DID
	 * @param options optional `since`, `cursor`, `limit`, `excludeValues`, and `signal`
	 * @returns verified commit, operation entries, and optional cursor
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
		return this.#withMacRetry(repo, COMMIT_MAC_PROFILE, options?.signal, async (mac) => {
			const res = await this.#withCredentialRetry(repo, options?.signal, (client, headers) =>
				client.get('com.atproto.space.listRepoOps', {
					signal: options?.signal,
					headers: { ...headers, ...mac.headers },
					params: {
						space: this.space,
						repo,
						...(options?.since !== undefined ? { since: options.since } : undefined),
						...(options?.cursor !== undefined ? { cursor: options.cursor } : undefined),
						...(options?.limit !== undefined ? { limit: options.limit } : undefined),
						...(options?.excludeValues !== undefined ? { excludeValues: options.excludeValues } : undefined),
					},
				}),
			);

			const commit = decodeWireCommit(res.data.commit);
			const verified = await verifyCommit(commit, {
				space: this.space,
				repo,
				headers: res.headers,
				keyShare: mac.keyShare,
				secret: mac.secret,
			});
			if (!verified.ok) {
				throw verified.error;
			}

			const ops: SpaceRepoOpEntry[] = res.data.ops.map((op) => ({
				rev: op.rev,
				collection: op.collection,
				rkey: op.rkey,
				cid: op.cid,
				prev: op.prev,
				...(op.value !== undefined ? { value: op.value } : undefined),
			}));

			return {
				commit,
				ops,
				...(res.data.cursor !== undefined ? { cursor: res.data.cursor } : undefined),
			};
		});
	}

	/**
	 * streams a writer's full space repository STAR archive (`com.atproto.space.getRepo`), verifying the
	 * commit's response MAC up front before yielding records. callers must drain `records` completely to verify
	 * the final `LtHash` digest against `commit.data`, and dispose the reader if stopping early.
	 *
	 * @param repo writer DID
	 * @param options optional abort signal
	 * @returns streaming verified repository reader
	 */
	async getRepoStream(repo: Did, options?: SpaceReadCallOptions): Promise<StreamedSpaceRepoReader> {
		return this.#withMacRetry(repo, COMMIT_MAC_PROFILE, options?.signal, async (mac) => {
			const res = await this.#withCredentialRetry(repo, options?.signal, (client, headers) =>
				client.get('com.atproto.space.getRepo', {
					signal: options?.signal,
					headers: { ...headers, ...mac.headers },
					params: { space: this.space, repo },
					as: 'stream',
				}),
			);

			const reader = await readVerifiedSpaceRepoStream(res.data, { space: this.space, repo });
			try {
				const verified = await verifyCommit(reader.commit, {
					space: this.space,
					repo,
					headers: res.headers,
					keyShare: mac.keyShare,
					secret: mac.secret,
				});
				if (!verified.ok) {
					throw verified.error;
				}
				return reader;
			} catch (err) {
				await reader.dispose();
				throw err;
			}
		});
	}

	/**
	 * fetches, MAC-verifies, and `LtHash`-verifies a writer's full space repository archive, returning the
	 * commit, 2048-byte `LtHash` state, and all records without double-hashing.
	 *
	 * @param repo writer DID
	 * @param options optional abort signal
	 * @returns verified commit, 2048-byte `LtHash` state, and records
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
			while (true) {
				const next = await reader.records.next();
				if (next.done) {
					return {
						commit: reader.commit,
						state: next.value.state(),
						records,
					};
				}
				records.push(next.value);
			}
		} finally {
			await reader.dispose();
		}
	}

	/**
	 * syncs a writer's space repository incrementally when `checkpoint` is given, automatically falling back to
	 * a full `getRepo()` snapshot if there is no checkpoint, the oplog is truncated, or the resulting `LtHash`
	 * diverges from the host's verified commit.
	 *
	 * @param repo writer DID
	 * @param checkpoint optional previous `{ rev, state }` checkpoint
	 * @param options optional `excludeValues`, `limit`, and `signal`
	 * @returns `'unchanged'`, `'incremental'`, or `'full'` sync result with the latest verified `LtHash` state
	 */
	async pullRepo(
		repo: Did,
		checkpoint?: PullRepoCheckpoint,
		options?: SpaceReadCallOptions & { excludeValues?: boolean; limit?: number },
	): Promise<PullRepoResult> {
		if (checkpoint !== undefined) {
			const allOps: SpaceRepoOpEntry[] = [];
			let cursor: string | undefined;
			let commit: SpaceRepoCommit | undefined;

			while (true) {
				const page = await this.listRepoOps(repo, {
					signal: options?.signal,
					since: checkpoint.rev,
					cursor,
					limit: options?.limit,
					excludeValues: options?.excludeValues,
				});

				commit = page.commit;
				for (const op of page.ops) {
					allOps.push(op);
				}

				if (page.cursor === undefined) {
					break;
				}
				cursor = page.cursor;
			}

			const lthash = LtHash.fromState(checkpoint.state).applyOps(allOps);
			if (commit !== undefined && lthash.matchesDigest(commit.data)) {
				if (allOps.length === 0 && commit.rev === checkpoint.rev) {
					return { mode: 'unchanged', commit, state: lthash.state() };
				}
				return { mode: 'incremental', commit, state: lthash.state(), ops: allOps };
			}
		}

		const full = await this.getRepo(repo, options);
		return {
			mode: 'full',
			commit: full.commit,
			state: full.state,
			records: full.records,
		};
	}

	/**
	 * streams a blob from a writer's PDS (`com.atproto.space.getBlob`).
	 *
	 * @param repo writer DID
	 * @param cid blob CID string
	 * @param options optional abort signal
	 * @returns blob byte stream and metadata, or `null` if `BlobNotFound`
	 */
	async getBlobStream(
		repo: Did,
		cid: string,
		options?: SpaceReadCallOptions,
	): Promise<SpaceBlobStream | null> {
		let res: { headers: Headers; data: ReadableStream<Uint8Array> };
		try {
			res = await this.#withCredentialRetry(repo, options?.signal, (client, headers) =>
				client.get('com.atproto.space.getBlob', {
					signal: options?.signal,
					headers,
					params: { space: this.space, repo, cid },
					as: 'stream',
				}),
			);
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
			...(contentType !== undefined ? { contentType } : undefined),
			...(contentLength !== undefined ? { contentLength } : undefined),
		};
	}

	/**
	 * fetches a blob from a writer's PDS into a `Uint8Array`, enforcing an optional `maxBytes` cap and
	 * verifying the blob's CIDv1 SHA-256 digest by default.
	 *
	 * @param repo writer DID
	 * @param cid blob CID string
	 * @param options optional `maxBytes`, `verifyCid` (default `true`), and `signal`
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
			...(res.contentType !== undefined ? { contentType: res.contentType } : undefined),
		};
	}

	/**
	 * lists blob CIDs referenced by a writer's space repository (`com.atproto.space.listBlobs`).
	 *
	 * @param repo writer DID
	 * @param options optional `cursor`, `limit`, and `signal`
	 * @returns blob CID strings and optional pagination cursor
	 */
	async listBlobs(
		repo: Did,
		options?: SpaceReadCallOptions & { cursor?: string; limit?: number },
	): Promise<{ cids: string[]; cursor?: string }> {
		const res = await this.#withCredentialRetry(repo, options?.signal, (client, headers) =>
			client.get('com.atproto.space.listBlobs', {
				signal: options?.signal,
				headers,
				params: {
					space: this.space,
					repo,
					...(options?.cursor !== undefined ? { cursor: options.cursor } : undefined),
					...(options?.limit !== undefined ? { limit: options.limit } : undefined),
				},
			}),
		);

		return {
			cids: res.data.cids,
			...(res.data.cursor !== undefined ? { cursor: res.data.cursor } : undefined),
		};
	}

	// #region internal transport & retry helpers

	async #resolvePds(did: Did, signal?: AbortSignal, noCache?: boolean): Promise<string> {
		const doc = await this.#didResolver.resolve(did, { signal, noCache });
		const pds = getPdsEndpoint(doc);
		if (!pds) {
			throw new SpaceHostResolutionError(`DID document for ${did} has no #atproto_pds endpoint`);
		}
		return pds;
	}

	async #resolveKemKey(did: Did, signal?: AbortSignal, noCache?: boolean): Promise<DidKeyString> {
		const doc = await this.#didResolver.resolve(did, { signal, noCache });
		const material = getAtprotoKemVerificationMaterial(doc);
		if (!material) {
			throw new SpaceHostResolutionError(`DID document for ${did} has no #atproto_kem key`);
		}

		const normalized = p256DidKeyFromVerificationMaterial(material);
		if (!normalized.ok) {
			throw new SpaceHostResolutionError(`invalid #atproto_kem key for ${did}`, {
				cause: normalized.error,
			});
		}

		return normalized.value;
	}

	async #withCredentialRetry<T>(
		audience: Did,
		signal: AbortSignal | undefined,
		run: (
			client: Client,
			authHeaders: Record<string, string>,
		) => Promise<{ ok: true; status: number; headers: Headers; data: T } | FailedClientResponse>,
	): Promise<{ ok: true; status: number; headers: Headers; data: T }> {
		const pds = await this.#resolvePds(audience, signal);
		const client = new Client({ handler: simpleFetchHandler({ service: pds, fetch: this.#fetch }) });

		const execute = async (
			forceRefresh: boolean,
		): Promise<{ ok: true; status: number; headers: Headers; data: T }> => {
			const cred = await this.#credentialProvider.getCredential(this.space, { signal, forceRefresh });
			const { headers } = await createCredentialPopHeaders({
				authorization: formatSpaceCredentialAuth(cred.token),
				audience,
				keypair: cred.keypair,
			});

			const response = await run(client, headers);
			if (!response.ok) {
				throw new ClientResponseError(response);
			}
			return response;
		};

		try {
			return await execute(false);
		} catch (err) {
			if (!isCredentialRetryError(err)) {
				throw err;
			}
			this.#credentialProvider.invalidate?.(this.space);
			return await execute(true);
		}
	}

	async #withMacRetry<T>(
		repo: Did,
		profile: SpaceMacProfile,
		signal: AbortSignal | undefined,
		run: (mac: {
			keyShare: DidKeyString;
			secret: Uint8Array<ArrayBuffer>;
			headers: Record<string, string>;
		}) => Promise<T>,
	): Promise<T> {
		const runWithKemKey = async (kemKey: DidKeyString): Promise<T> => {
			const { keyShare, secret } = await encapsulateSpaceMacKey(kemKey);
			return run({
				keyShare,
				secret,
				headers: {
					[MAC_REQUEST_HEADER]: formatAcceptSignatureHeader(profile, keyShare),
				},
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
