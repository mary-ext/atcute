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
import { type SpaceCheckpoint, advanceSpaceCheckpoint, planSpaceCatchUp } from '@atcute/space/checkpoint';
import { encapsulate, p256DidKeyFromVerificationMaterial } from '@atcute/space/kem';
import { LtHash, formatRecordPath } from '@atcute/space/lthash';
import {
	COMMIT_MAC_PROFILE,
	MAC_REQUEST_HEADER,
	RECORD_MAC_PROFILE,
	type SpaceMacProfile,
	formatMacRequest,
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
import { concat } from '@atcute/uint8array';

import {
	type ResolveSpaceCredentialOptions,
	type SpaceCredential,
	type SpaceCredentialResolver,
	credentialHeaders,
} from './credentials.ts';
import {
	SpaceAccessDeniedError,
	type SpaceAccessDeniedReason,
	SpaceBlobCidMismatchError,
	SpaceBlobTooLargeError,
	SpaceDelegationError,
	SpaceDeletedError,
	SpaceHostResolutionError,
	type SpaceHostResolutionReason,
	SpaceRepoUnavailableError,
	type SpaceRepoUnavailableReason,
	SpaceSuspendedError,
	type SpaceSuspendedReason,
	SpaceTokenRejectedError,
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

/** result of {@link SpaceReader.checkStatus} */
export type SpaceStatus =
	| {
			readonly type: 'available';
			readonly credential: SpaceCredential;
	  }
	| {
			readonly type: 'deleted';
	  }
	| {
			readonly type: 'denied';
			readonly reason: SpaceAccessDeniedReason;
	  }
	| {
			readonly type: 'suspended';
			readonly reason: SpaceSuspendedReason;
	  };

/** active writer entry returned by `listWriters` / `getWriterSet` */
export interface SpaceWriterEntry {
	readonly repo: Did;
	readonly repoRev: Tid;
	readonly data: Uint8Array;
	readonly spaceRev: Tid;
}

/** removed writer entry returned by `listWriters` / `getWriterSet` */
export interface SpaceWriterRemoval {
	readonly repo: Did;
	readonly spaceRev: Tid;
}

/** discriminated writer update from a single `listWriters` page */
export type SpaceWriterUpdate =
	| ({ readonly type: 'repo_write' } & SpaceWriterEntry)
	| ({ readonly type: 'repo_removed' } & SpaceWriterRemoval);

/** options for {@link SpaceReader.getWriterSet} */
export interface SpaceWriterSetOptions extends SpaceReadCallOptions {
	/** locally persisted space checkpoint; omit for an initial full listing */
	readonly checkpoint?: SpaceCheckpoint;
	/** maximum checkpoint age in milliseconds before falling back to a full listing (defaults to 72 hours) */
	readonly retentionWindow?: number;
	/** page size passed to `listWriters` */
	readonly limit?: number;
}

/** result of {@link SpaceReader.getWriterSet} */
export interface SpaceWriterSetResult {
	/** whether the whole writer set was listed; when `true`, drop any locally stored repo not named in `writers` */
	readonly complete: boolean;
	/** active writers observed in this listing */
	readonly writers: SpaceWriterEntry[];
	/** writers explicitly reported as removed in this listing */
	readonly removed: SpaceWriterRemoval[];
	/** updated space checkpoint to persist after durably syncing `writers` and dropping removals */
	readonly checkpoint: SpaceCheckpoint;
}

/** reason a writer's repository is unavailable during {@link SpaceReader.sync} */
export type SpaceWriterUnavailableReason =
	| Exclude<SpaceRepoUnavailableReason, 'not_found'>
	| SpaceHostResolutionReason;

/** per-writer outcome yielded by {@link SpaceReader.sync} */
export type SpaceWriterOutcome =
	| {
			readonly type: 'synced';
			readonly repo: Did;
			readonly spaceRev: Tid;
			readonly result: SyncRepoResult;
	  }
	| {
			readonly type: 'removed';
			readonly repo: Did;
			readonly spaceRev: Tid;
	  }
	| {
			readonly type: 'unavailable';
			readonly repo: Did;
			readonly spaceRev: Tid;
			readonly reason: SpaceWriterUnavailableReason;
			readonly error: unknown;
	  }
	| {
			readonly type: 'failed';
			readonly repo: Did;
			readonly spaceRev: Tid;
			readonly error: unknown;
	  };

/** terminal result of {@link SpaceReader.sync} */
export type SpaceSyncResult =
	| {
			readonly type: 'completed';
			/** checkpoint advanced only past the contiguous prefix of settled writers before the first failure */
			readonly checkpoint: SpaceCheckpoint;
			/** whether the whole writer set was listed; when `true`, drop any local repo not in `writers` */
			readonly complete: boolean;
			/** active writer DIDs returned by `listWriters` */
			readonly writers: Did[];
			/** writer DIDs that failed during this sync */
			readonly failed: Did[];
	  }
	| {
			readonly type: 'deleted';
	  }
	| {
			readonly type: 'denied';
			readonly reason: SpaceAccessDeniedReason;
	  }
	| {
			readonly type: 'suspended';
			readonly reason: SpaceSuspendedReason;
	  };

/** options for {@link SpaceReader.sync} */
export interface SpaceSyncOptions extends SpaceReadCallOptions {
	/** locally persisted space checkpoint; omit for an initial full sync */
	readonly checkpoint?: SpaceCheckpoint;
	/** maximum checkpoint age in milliseconds before falling back to a full listing (defaults to 72 hours) */
	readonly retentionWindow?: number;
	/** returns the locally persisted repo head for `repo`, or `null`/`undefined` for a full snapshot */
	readonly head?: (repo: Did) => SpaceRepoHead | null | undefined | Promise<SpaceRepoHead | null | undefined>;
	/** optional lookup checking each first-seen op's `prev` CID against local storage */
	readonly lookup?: (
		repo: Did,
		collection: Nsid,
		rkey: RecordKey,
	) => string | CID.Cid | null | undefined | Promise<string | CID.Cid | null | undefined>;
	/**
	 * maximum number of writer repositories synced in parallel
	 *
	 * @default 4
	 */
	readonly concurrency?: number;
}

/** streaming whole-space sync returned by {@link SpaceReader.sync} */
export interface SpaceSync extends AsyncIterable<SpaceWriterOutcome> {
	/**
	 * returns the terminal result after iteration finishes.
	 *
	 * @returns space-level sync result
	 * @throws {Error} if called before iteration completes
	 */
	result(): SpaceSyncResult;
}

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

/** looks up the locally stored CID for a record path */
export type SpaceCidLookup = (
	collection: Nsid,
	rkey: RecordKey,
) => string | CID.Cid | null | undefined | Promise<string | CID.Cid | null | undefined>;

/** local repo sync state passed to {@link SpaceReader.syncRepo} and {@link SpaceReader.sync} */
export interface SpaceRepoHead {
	readonly rev: Tid;
	/** persisted 2048-byte `LtHash` state */
	readonly state: Uint8Array;
}

/** options for {@link SpaceReader.syncRepo} */
export interface SyncRepoOptions extends SpaceReadCallOptions {
	/** locally persisted repo head; omit for an initial full snapshot */
	readonly head?: SpaceRepoHead;
	/** optional lookup checking each first-seen op's `prev` CID against local storage */
	readonly lookup?: SpaceCidLookup;
	/** page size passed to `listRepoOps` */
	readonly limit?: number;
}

/** net per-record change returned by an incremental {@link SpaceReader.syncRepo} */
export type SpaceRepoChange =
	| {
			readonly type: 'put';
			readonly collection: Nsid;
			readonly rkey: RecordKey;
			readonly cid: string;
			readonly prev: string | null;
			readonly value: Record<string, unknown>;
	  }
	| {
			readonly type: 'delete';
			readonly collection: Nsid;
			readonly rkey: RecordKey;
			readonly prev: string;
	  };

/** result of {@link SpaceReader.syncRepo} */
export type SyncRepoResult =
	| {
			readonly type: 'unchanged';
			readonly commit: SpaceRepoCommit;
			readonly state: Uint8Array<ArrayBuffer>;
	  }
	| {
			readonly type: 'changes';
			readonly commit: SpaceRepoCommit;
			readonly state: Uint8Array<ArrayBuffer>;
			readonly changes: SpaceRepoChange[];
	  }
	| {
			readonly type: 'snapshot';
			readonly commit: SpaceRepoCommit;
			readonly state: Uint8Array<ArrayBuffer>;
			readonly records: VerifiedSpaceRepoEntry[];
	  }
	| {
			readonly type: 'empty';
	  };

/** streaming blob response returned by {@link SpaceReader.streamBlob} */
export interface SpaceBlobStream {
	readonly stream: ReadableStream<Uint8Array>;
	readonly contentType?: string;
	readonly contentLength?: number;
}

/** options for {@link SpaceReader.getBlob} */
export interface GetSpaceBlobOptions extends SpaceReadCallOptions {
	/** abort and throw {@link SpaceBlobTooLargeError} if the blob exceeds this byte size */
	readonly maxBytes?: number;
}

// #endregion

// #region helpers

type HostRole = 'authority' | 'writer';

interface ResolvedHost {
	readonly pds: string;
	readonly kemKey?: DidKeyString;
	readonly fresh: boolean;
}

const CREDENTIAL_RETRY_ERRORS = new Set([
	'CredentialRevoked',
	'JwtExpired',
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

const normalizeCid = (cid: string | CID.Cid | null | undefined): string | null => {
	if (cid === null || cid === undefined) {
		return null;
	}
	if (typeof cid === 'string') {
		return cid;
	}
	return CID.toString(cid);
};

const isValidOpValueCid = (cidStr: string, value: unknown): value is Record<string, unknown> => {
	if (!isPlainObject(value)) {
		return false;
	}

	let expectedCid: CID.Cid;
	try {
		expectedCid = CID.fromString(cidStr);
	} catch {
		return false;
	}
	if (expectedCid.codec !== CID.CODEC_DCBOR) {
		return false;
	}

	let actualCid: CID.Cid;
	try {
		actualCid = CID.createSync(CID.CODEC_DCBOR, CBOR.encode(value));
	} catch {
		return false;
	}

	return CID.equals(actualCid, expectedCid);
};

// #endregion

/** verified cross-PDS reader for an AT Protocol space. */
export class SpaceReader {
	/** space ref this reader is bound to */
	readonly space: SpaceRef;
	/** space authority DID parsed from {@link space} */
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
	 * probes the space's status with the authority, bypassing any cached credential.
	 *
	 * @param options additional options
	 * @returns space status reported by the authority
	 */
	async checkStatus(options?: SpaceReadCallOptions): Promise<SpaceStatus> {
		try {
			const credential = await this.#credentialResolver.resolve(this.space, {
				signal: options?.signal,
				noCache: true,
			});
			return { type: 'available', credential };
		} catch (err) {
			if (err instanceof SpaceDeletedError) {
				return { type: 'deleted' };
			}
			if (err instanceof SpaceAccessDeniedError) {
				return { type: 'denied', reason: err.reason };
			}
			if (err instanceof SpaceSuspendedError) {
				return { type: 'suspended', reason: err.reason };
			}
			throw err;
		}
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
					type: 'repo_write',
					repo: entry.repo,
					repoRev: entry.repoRev,
					data: CBOR.fromBytes(entry.data),
					spaceRev: entry.spaceRev,
				});
			} else if (entry.$type === 'com.atproto.space.defs#repoRemoved') {
				repos.push({
					type: 'repo_removed',
					repo: entry.repo,
					spaceRev: entry.spaceRev,
				});
			}
		}

		return {
			repos,
			cursor: res.data.cursor ?? undefined,
		};
	}

	/**
	 * fetches the space's writer set from the space host, resuming incrementally from `options.checkpoint` when
	 * within the removal-retention window or listing the whole writer set otherwise.
	 *
	 * @param options optional checkpoint, retention window, page limit, and abort signal
	 * @returns active writers, removed writers, whether the listing is complete, and the next checkpoint
	 */
	async getWriterSet(options?: SpaceWriterSetOptions): Promise<SpaceWriterSetResult> {
		// capture before paging so the 72-hour retention clock is conservative across slow listings
		const startedAt = Date.now();
		const plan = planSpaceCatchUp(options?.checkpoint, {
			now: startedAt,
			retentionWindow: options?.retentionWindow,
		});
		const complete = plan.type === 'whole';

		const active = new Map<Did, SpaceWriterEntry>();
		const removed = new Map<Did, SpaceWriterRemoval>();
		const seenCursors = new Set<string>();

		let cursor: string | undefined = plan.type === 'since' ? plan.cursor : undefined;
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

				const prevRev = active.get(entry.repo)?.spaceRev ?? removed.get(entry.repo)?.spaceRev;
				if (prevRev !== undefined && entry.spaceRev < prevRev) {
					continue;
				}

				if (entry.type === 'repo_write') {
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

			if (!page.cursor || page.repos.length === 0 || seenCursors.has(page.cursor)) {
				break;
			}
			seenCursors.add(page.cursor);
			cursor = page.cursor;
		}

		return {
			complete,
			writers: [...active.values()],
			removed: [...removed.values()],
			checkpoint: advanceSpaceCheckpoint(options?.checkpoint, maxSpaceRev, { now: startedAt }),
		};
	}

	/**
	 * syncs the space's writer set, yielding per-writer outcomes without aborting on individual failures.
	 *
	 * @param options additional options
	 * @returns single-use streaming sync
	 * @throws {RangeError} if `options.concurrency` is not a positive integer
	 */
	sync(options?: SpaceSyncOptions): SpaceSync {
		const concurrency = options?.concurrency ?? 4;
		if (!Number.isInteger(concurrency) || concurrency < 1) {
			throw new RangeError(`concurrency must be a positive integer`);
		}

		let started = false;
		let terminal: SpaceSyncResult | undefined;

		const runSync = async function* (self: SpaceReader): AsyncGenerator<SpaceWriterOutcome, void, void> {
			const userSignal = options?.signal;
			userSignal?.throwIfAborted();

			const syncController = new AbortController();
			const signal =
				userSignal !== undefined
					? AbortSignal.any([userSignal, syncController.signal])
					: syncController.signal;

			let listed: SpaceWriterSetResult;
			try {
				listed = await self.getWriterSet({
					checkpoint: options?.checkpoint,
					retentionWindow: options?.retentionWindow,
					signal,
				});
			} catch (err) {
				if (err instanceof SpaceDeletedError) {
					terminal = { type: 'deleted' };
					return;
				}
				if (err instanceof SpaceAccessDeniedError) {
					terminal = { type: 'denied', reason: err.reason };
					return;
				}
				if (err instanceof SpaceSuspendedError) {
					terminal = { type: 'suspended', reason: err.reason };
					return;
				}
				throw err;
			}

			userSignal?.throwIfAborted();

			type TimelineItem =
				| ({ readonly kind: 'write' } & SpaceWriterEntry)
				| ({ readonly kind: 'removed' } & SpaceWriterRemoval);

			const timeline: TimelineItem[] = [
				...listed.writers.map((w) => ({ kind: 'write' as const, ...w })),
				...listed.removed.map((r) => ({ kind: 'removed' as const, ...r })),
			];
			timeline.sort((a, b) => (a.spaceRev < b.spaceRev ? -1 : a.spaceRev > b.spaceRev ? 1 : 0));

			const activeWriterDids = listed.writers.map((w) => w.repo);
			const statuses: ('settled' | 'failed' | undefined)[] = Array.from({ length: timeline.length });

			let nextIndex = 0;
			let activeSlots = 0;
			let inFlight = 0;
			const ready: SpaceWriterOutcome[] = [];
			let spaceStop: Exclude<SpaceSyncResult, { type: 'completed' }> | undefined;
			let fatalError: { value: unknown } | undefined;
			let wake: (() => void) | undefined;

			const notify = () => {
				const fn = wake;
				wake = undefined;
				fn?.();
			};

			const onUserAbort = () => {
				syncController.abort();
				notify();
			};
			userSignal?.addEventListener('abort', onUserAbort, { once: true });

			const runWriter = async (
				index: number,
				item: { readonly kind: 'write' } & SpaceWriterEntry,
			): Promise<void> => {
				let head: SpaceRepoHead | undefined;
				if (options?.head !== undefined) {
					try {
						const rawHead = await options.head(item.repo);
						if (rawHead !== null && rawHead !== undefined) {
							// validate state eagerly so invalid caller state throws instead of becoming 'failed'
							const localHash = LtHash.fromState(rawHead.state);
							if (
								rawHead.rev > item.repoRev ||
								(rawHead.rev === item.repoRev && localHash.matchesDigest(item.data))
							) {
								statuses[index] = 'settled';
								activeSlots--;
								schedule();
								return;
							}
							head = rawHead;
						}
					} catch (err) {
						activeSlots--;
						if (!syncController.signal.aborted && fatalError === undefined) {
							fatalError = { value: err };
							syncController.abort();
						}
						return;
					}
				}

				if (syncController.signal.aborted || userSignal?.aborted) {
					activeSlots--;
					return;
				}

				let lookupError: { value: unknown } | undefined;
				const repoLookup: SpaceCidLookup | undefined =
					options?.lookup !== undefined
						? async (collection, rkey) => {
								try {
									return await options.lookup!(item.repo, collection, rkey);
								} catch (err) {
									lookupError = { value: err };
									throw err;
								}
							}
						: undefined;

				try {
					const result = await self.syncRepo(item.repo, {
						head,
						lookup: repoLookup,
						signal,
					});

					if (syncController.signal.aborted || userSignal?.aborted) {
						activeSlots--;
						return;
					}

					statuses[index] = 'settled';
					ready.push({
						type: 'synced',
						repo: item.repo,
						spaceRev: item.spaceRev,
						result,
					});
				} catch (err) {
					if (lookupError !== undefined) {
						activeSlots--;
						if (!syncController.signal.aborted && fatalError === undefined) {
							fatalError = lookupError;
							syncController.abort();
						}
						return;
					}

					if (userSignal?.aborted) {
						activeSlots--;
						if (fatalError === undefined) {
							fatalError = { value: userSignal.reason };
							syncController.abort();
						}
						return;
					}

					if (syncController.signal.aborted) {
						activeSlots--;
						return;
					}

					if (err instanceof SpaceDeletedError) {
						activeSlots--;
						if (spaceStop === undefined) {
							spaceStop = { type: 'deleted' };
							syncController.abort();
						}
						return;
					}
					if (err instanceof SpaceAccessDeniedError) {
						activeSlots--;
						if (spaceStop === undefined) {
							spaceStop = { type: 'denied', reason: err.reason };
							syncController.abort();
						}
						return;
					}
					if (err instanceof SpaceSuspendedError) {
						activeSlots--;
						if (spaceStop === undefined) {
							spaceStop = { type: 'suspended', reason: err.reason };
							syncController.abort();
						}
						return;
					}

					if (err instanceof SpaceDelegationError || err instanceof SpaceTokenRejectedError) {
						activeSlots--;
						if (fatalError === undefined) {
							fatalError = { value: err };
							syncController.abort();
						}
						return;
					}

					if (err instanceof SpaceRepoUnavailableError && err.reason !== 'not_found') {
						statuses[index] = 'settled';
						ready.push({
							type: 'unavailable',
							repo: item.repo,
							spaceRev: item.spaceRev,
							reason: err.reason,
							error: err,
						});
						return;
					}
					if (err instanceof SpaceHostResolutionError) {
						statuses[index] = 'settled';
						ready.push({
							type: 'unavailable',
							repo: item.repo,
							spaceRev: item.spaceRev,
							reason: err.reason,
							error: err,
						});
						return;
					}

					statuses[index] = 'failed';
					ready.push({
						type: 'failed',
						repo: item.repo,
						spaceRev: item.spaceRev,
						error: err,
					});
				}
			};

			const isStopped = (): boolean => {
				return (
					syncController.signal.aborted ||
					userSignal?.aborted === true ||
					spaceStop !== undefined ||
					fatalError !== undefined
				);
			};

			const schedule = () => {
				if (isStopped()) {
					return;
				}

				while (activeSlots < concurrency && nextIndex < timeline.length) {
					const index = nextIndex++;
					const item = timeline[index]!;

					if (item.kind === 'removed') {
						statuses[index] = 'settled';
						activeSlots++;
						ready.push({
							type: 'removed',
							repo: item.repo,
							spaceRev: item.spaceRev,
						});
						notify();
						continue;
					}

					activeSlots++;
					inFlight++;
					void runWriter(index, item).finally(() => {
						inFlight--;
						notify();
					});
				}
			};

			try {
				schedule();

				while (true) {
					while (ready.length > 0 && !isStopped()) {
						const outcome = ready.shift()!;
						activeSlots--;
						schedule();
						yield outcome;
					}

					if (userSignal?.aborted) {
						syncController.abort();
						throw userSignal.reason;
					}
					if (fatalError !== undefined) {
						throw fatalError.value;
					}
					if (spaceStop !== undefined) {
						terminal = spaceStop;
						return;
					}
					if (nextIndex >= timeline.length && inFlight === 0 && ready.length === 0) {
						break;
					}

					await new Promise<void>((resolve) => {
						wake = resolve;
					});
				}
			} finally {
				userSignal?.removeEventListener('abort', onUserAbort);
				syncController.abort();
			}

			const firstFailed = statuses.indexOf('failed');
			const settledEnd = firstFailed === -1 ? timeline.length : firstFailed;
			const maxSettledRev = settledEnd > 0 ? timeline[settledEnd - 1]!.spaceRev : undefined;

			let nextCheckpoint: SpaceCheckpoint;
			if (firstFailed === -1) {
				nextCheckpoint = listed.checkpoint;
			} else if (listed.complete) {
				nextCheckpoint =
					maxSettledRev !== undefined
						? { spaceRev: maxSettledRev, seenAt: listed.checkpoint.seenAt }
						: { seenAt: listed.checkpoint.seenAt };
			} else {
				nextCheckpoint = advanceSpaceCheckpoint(options?.checkpoint, maxSettledRev, {
					now: options?.checkpoint?.seenAt ?? listed.checkpoint.seenAt,
				});
			}

			const failed: Did[] = [];
			for (let i = 0; i < timeline.length; i++) {
				if (statuses[i] === 'failed') {
					failed.push(timeline[i]!.repo);
				}
			}

			terminal = {
				type: 'completed',
				checkpoint: nextCheckpoint,
				complete: listed.complete,
				writers: activeWriterDids,
				failed,
			};
		};

		return {
			[Symbol.asyncIterator]: () => {
				if (started) {
					throw new Error(`space sync has already been iterated`);
				}
				started = true;
				return runSync(this);
			},
			result() {
				if (terminal === undefined) {
					throw new Error(`space sync has not finished iterating`);
				}
				return terminal;
			},
		};
	}

	/**
	 * lists records from a writer's space repository. responses are not MAC-verified; use {@link getRecord},
	 * {@link getRepo}, or {@link streamRepo} for verified record data.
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
			cursor: res.data.cursor ?? undefined,
		};
	}

	/**
	 * fetches and MAC/CID-verifies a single record from a writer's PDS.
	 *
	 * @param repo writer DID
	 * @param collection record collection NSID
	 * @param rkey record key
	 * @param options additional options
	 * @returns verified record, or `null` if `RecordNotFound`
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
	 * fetches and MAC-verifies the latest commit in a writer's repo.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns verified repository commit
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
	 * fetches a single page of repository operations alongside the MAC-verified latest commit.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a page of operations and the latest commit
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
				cursor: res.data.cursor ?? undefined,
			};
		});
	}

	/**
	 * streams a writer's full space repository archive, verifying the commit MAC up front and verifying records
	 * as they are read. callers must drain `records` or call `dispose()` to release the underlying stream.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns a streaming repository reader
	 */
	async streamRepo(repo: Did, options?: SpaceReadCallOptions): Promise<SpaceRepoReader> {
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
	 * fetches and verifies a writer's full space repository archive in memory.
	 *
	 * @param repo writer DID
	 * @param options additional options
	 * @returns verified commit, `LtHash` state, and records
	 */
	async getRepo(
		repo: Did,
		options?: SpaceReadCallOptions,
	): Promise<{
		commit: SpaceRepoCommit;
		state: Uint8Array<ArrayBuffer>;
		records: VerifiedSpaceRepoEntry[];
	}> {
		const reader = await this.streamRepo(repo, options);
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
	 * @param options additional options
	 * @returns sync result
	 * @throws {TypeError} if `options.head.state` is not 2048 bytes long
	 * @throws {SpaceRepoVerificationError} if the repo rolled back or the fallback archive fails verification
	 */
	async syncRepo(repo: Did, options?: SyncRepoOptions): Promise<SyncRepoResult> {
		const head = options?.head;
		if (head !== undefined) {
			const lthash = LtHash.fromState(head.state);
			const collapsed = new Map<
				string,
				{
					collection: Nsid;
					rkey: RecordKey;
					cid: string | null;
					prev: string | null;
					value: unknown;
				}
			>();
			const seenCursors = new Set<string>();
			const lookup = options?.lookup;

			let cursor: string | undefined;
			let commit: SpaceRepoCommit | undefined;
			let prevOpRev: Tid | undefined;
			let opCount = 0;
			let diverged = false;

			while (true) {
				let page: { commit: SpaceRepoCommit; ops: SpaceRepoOpEntry[]; cursor?: string };
				try {
					page = await this.listRepoOps(repo, {
						signal: options?.signal,
						since: head.rev,
						cursor,
						limit: options?.limit,
					});
				} catch (err) {
					if (err instanceof SpaceRepoUnavailableError && err.reason === 'not_found') {
						return { type: 'empty' };
					}
					if (err instanceof ClientResponseError && err.error === 'InvalidCursor') {
						diverged = true;
						break;
					}
					throw err;
				}

				commit = page.commit;
				if (commit.rev < head.rev) {
					throw new SpaceRepoVerificationError(
						`repo commit rev rolled back from ${head.rev} to ${commit.rev}`,
					);
				}
				if (prevOpRev !== undefined && commit.rev < prevOpRev) {
					diverged = true;
					break;
				}

				for (const op of page.ops) {
					if (op.rev <= head.rev || op.rev > commit.rev || (prevOpRev !== undefined && op.rev < prevOpRev)) {
						diverged = true;
						break;
					}
					prevOpRev = op.rev;
					opCount++;

					const path = formatRecordPath(op.collection, op.rkey);
					const existing = collapsed.get(path);
					if (existing !== undefined) {
						if (op.prev !== existing.cid) {
							diverged = true;
							break;
						}
					} else if (lookup !== undefined) {
						const currentCid = normalizeCid(await lookup(op.collection, op.rkey));
						if (op.prev !== currentCid) {
							diverged = true;
							break;
						}
					}

					lthash.applyOp(op);
					collapsed.set(path, {
						collection: op.collection,
						rkey: op.rkey,
						cid: op.cid,
						prev: existing !== undefined ? existing.prev : op.prev,
						value: op.cid !== null ? op.value : undefined,
					});
				}

				if (diverged) {
					break;
				}
				if (!page.cursor) {
					break;
				}
				if (page.ops.length === 0 || seenCursors.has(page.cursor)) {
					diverged = true;
					break;
				}
				seenCursors.add(page.cursor);
				cursor = page.cursor;
			}

			if (!diverged && commit !== undefined && lthash.matchesDigest(commit.data)) {
				if (opCount === 0 && commit.rev === head.rev) {
					return { type: 'unchanged', commit, state: lthash.state() };
				}

				const changes: SpaceRepoChange[] = [];
				for (const entry of collapsed.values()) {
					// a record created then deleted, or reverted to its starting CID, has no net change
					if (entry.cid === entry.prev) {
						continue;
					}

					if (entry.cid !== null) {
						if (!isValidOpValueCid(entry.cid, entry.value)) {
							diverged = true;
							break;
						}
						changes.push({
							type: 'put',
							collection: entry.collection,
							rkey: entry.rkey,
							cid: entry.cid,
							prev: entry.prev,
							value: entry.value,
						});
					} else if (entry.prev !== null) {
						changes.push({
							type: 'delete',
							collection: entry.collection,
							rkey: entry.rkey,
							prev: entry.prev,
						});
					}
				}

				if (!diverged) {
					return { type: 'changes', commit, state: lthash.state(), changes };
				}
			}
		}

		let full: {
			commit: SpaceRepoCommit;
			state: Uint8Array<ArrayBuffer>;
			records: VerifiedSpaceRepoEntry[];
		};
		try {
			full = await this.getRepo(repo, { signal: options?.signal });
		} catch (err) {
			if (err instanceof SpaceRepoUnavailableError && err.reason === 'not_found') {
				return { type: 'empty' };
			}
			throw err;
		}

		if (head !== undefined && full.commit.rev < head.rev) {
			throw new SpaceRepoVerificationError(
				`repo commit rev rolled back from ${head.rev} to ${full.commit.rev}`,
			);
		}

		return {
			type: 'snapshot',
			commit: full.commit,
			state: full.state,
			records: full.records,
		};
	}

	/**
	 * streams a blob from a writer's PDS without buffering or verifying its CID; use {@link getBlob} for
	 * CID-verified reads with an optional byte cap.
	 *
	 * @param repo writer DID
	 * @param cid blob CID string
	 * @param options additional options
	 * @returns blob byte stream and metadata, or `null` if `BlobNotFound`
	 */
	async streamBlob(repo: Did, cid: string, options?: SpaceReadCallOptions): Promise<SpaceBlobStream | null> {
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
	 * @throws {TypeError} if `cid` is not a valid CIDv1 SHA-256 raw/DAG-CBOR CID
	 * @throws {SpaceBlobTooLargeError} if the blob exceeds `maxBytes`
	 * @throws {SpaceBlobCidMismatchError} if the fetched bytes do not match `cid`
	 */
	async getBlob(
		repo: Did,
		cid: string,
		options?: GetSpaceBlobOptions,
	): Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType?: string } | null> {
		let expected: CID.Cid;
		try {
			expected = CID.fromString(cid);
		} catch (cause) {
			throw new TypeError(`invalid blob cid: ${cid}`, { cause });
		}

		const res = await this.streamBlob(repo, cid, options);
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
		const actual = await CID.create(
			expected.codec === CID.CODEC_DCBOR ? CID.CODEC_DCBOR : CID.CODEC_RAW,
			bytes,
		);

		if (!CID.equals(actual, expected)) {
			throw new SpaceBlobCidMismatchError(cid);
		}

		return {
			bytes,
			contentType: res.contentType,
		};
	}

	/**
	 * lists blob CIDs referenced by a writer's space repository. responses are not MAC-verified.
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
			cursor: res.data.cursor ?? undefined,
		};
	}

	// #region internal transport & retry helpers

	async #resolveHost(
		did: Did,
		signal: AbortSignal | undefined,
		noCache: boolean,
		needKem: boolean,
	): Promise<ResolvedHost> {
		let fresh = noCache;
		let doc = await this.#didResolver.resolve(did, { signal, noCache: fresh });
		let material = needKem ? getAtprotoKemVerificationMaterial(doc) : undefined;
		if (needKem && !material && !fresh) {
			fresh = true;
			doc = await this.#didResolver.resolve(did, { signal, noCache: true });
			material = getAtprotoKemVerificationMaterial(doc);
		}

		const pds = getPdsEndpoint(doc);
		if (!pds) {
			throw new SpaceHostResolutionError(`DID document for ${did} has no #atproto_pds endpoint`, 'no_pds');
		}
		const validPds = assertValidPdsUrl(pds, did);

		if (!needKem) {
			return { pds: validPds, fresh };
		}

		if (!material) {
			throw new SpaceHostResolutionError(`DID document for ${did} has no #atproto_kem key`, 'no_kem_key');
		}

		let kemKey: DidKeyString;
		try {
			kemKey = p256DidKeyFromVerificationMaterial(material);
		} catch (cause) {
			throw new SpaceHostResolutionError(`invalid #atproto_kem key for ${did}`, 'invalid_kem_key', { cause });
		}

		return { pds: validPds, kemKey, fresh };
	}

	#classifyHostError(err: unknown, audience: Did, role: HostRole, failedCred?: SpaceCredential): unknown {
		if (!(err instanceof ClientResponseError)) {
			return err;
		}

		if (role === 'authority') {
			switch (err.error) {
				case 'SpaceDeleted': {
					this.#credentialResolver.evict?.(this.space, failedCred);
					return new SpaceDeletedError(this.space, { cause: err });
				}
				case 'SpaceNotFound': {
					this.#credentialResolver.evict?.(this.space, failedCred);
					return new SpaceAccessDeniedError(this.space, 'not_found', { cause: err });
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
				case 'RepoNotFound': {
					return new SpaceRepoUnavailableError(audience, 'not_found', { cause: err });
				}
				case 'SpaceNotFound': {
					return new SpaceRepoUnavailableError(audience, 'space_not_found', { cause: err });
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
		run: (
			client: Client,
			authHeaders: Record<string, string>,
			host: ResolvedHost,
		) => Promise<R | FailedClientResponse>,
		options?: {
			readonly needKem?: boolean;
			readonly initialHost?: ResolvedHost;
		},
	): Promise<R> {
		const needKem = options?.needKem === true;

		let [host, cred] = await Promise.all([
			options?.initialHost !== undefined
				? Promise.resolve(options.initialHost)
				: this.#resolveHost(audience, signal, false, needKem),
			this.#credentialResolver.resolve(this.space, { signal }),
		]);

		let retriedCred = false;
		let retriedMigration = false;

		while (true) {
			const headers = await credentialHeaders(cred, audience);
			const client = new Client({ handler: simpleFetchHandler({ service: host.pds, fetch: this.#fetch }) });

			const response = await run(client, headers, host);
			if (response.ok) {
				return response;
			}

			const err = new ClientResponseError(response);

			if (!retriedCred && isCredentialRetryError(err, role)) {
				retriedCred = true;

				if (role === 'authority' && !host.fresh) {
					host = await this.#resolveHost(audience, signal, true, false);
				}

				let credNoCache = true;
				if (this.#credentialResolver.evict !== undefined) {
					this.#credentialResolver.evict(this.space, cred);
					credNoCache = false;
				}

				cred = await this.#credentialResolver.resolve(this.space, { signal, noCache: credNoCache });
				continue;
			}

			if (
				role === 'writer' &&
				!retriedMigration &&
				!host.fresh &&
				(err.error === 'RepoNotFound' || err.error === 'RepoDeactivated')
			) {
				retriedMigration = true;

				let freshHost: ResolvedHost;
				try {
					freshHost = await this.#resolveHost(audience, signal, true, needKem);
				} catch (didErr) {
					if (signal?.aborted || err.error === 'RepoNotFound') {
						// fail closed on RepoNotFound so callers never treat an unconfirmed miss as empty
						throw didErr;
					}
					throw this.#classifyHostError(err, audience, role, cred);
				}

				if (freshHost.pds !== host.pds) {
					host = freshHost;
					continue;
				}
			}

			throw this.#classifyHostError(err, audience, role, cred);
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
		let usedHost: ResolvedHost | undefined;

		const runWithHost = (initialHost?: ResolvedHost): Promise<T> => {
			return run((send) => {
				return this.#withCredentialRetry(
					repo,
					'writer',
					signal,
					async (client, authHeaders, host) => {
						usedHost = host;
						const { keyShare, secret } = await encapsulate(host.kemKey!);
						const res = await send(client, {
							...authHeaders,
							[MAC_REQUEST_HEADER]: formatMacRequest(profile, keyShare),
						});
						if (!res.ok) {
							return res;
						}

						return { ...res, keyShare, secret };
					},
					{ needKem: true, initialHost },
				);
			});
		};

		try {
			return await runWithHost();
		} catch (err) {
			if (!(err instanceof SpaceMacError) || usedHost?.fresh) {
				throw err;
			}

			// the writer's #atproto_kem key may have rotated since it was cached
			const freshHost = await this.#resolveHost(repo, signal, true, true);
			if (freshHost.kemKey === usedHost?.kemKey) {
				throw err;
			}

			return await runWithHost(freshHost);
		}
	}

	// #endregion
}
