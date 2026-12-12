import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { Queue } from '@mary-ext/ds-queue';

import { decodeCommit } from './commit.ts';
import {
	BlockMismatchError,
	InvalidMstNodeError,
	MissingBlockError,
	RepoError,
	VisitedCidError,
} from './errors.ts';
import { MAX_MST_DEPTH, parseMstKey } from './mst/key.ts';
import { deserializeMstNode } from './mst/node.ts';
import { assertDagCborCid } from './storage.ts';
import { type Commit, RepoEntry, type RepoReaderOptions } from './types.ts';
import { CidMap } from './utils/cid-map.ts';
import { CidSet } from './utils/cid-set.ts';

type EntryMeta = { t: 0 } | { t: 1; d: number } | { t: 2; k: string };

type RecordTask = {
	e: CarEntry;
	k: string;
};

type NodeTask = {
	e: CarEntry;
	d: number;
	below: NodeTask | null;
};

/** block referenced by the repository but absent from the stream */
export type MissingBlockEntry =
	| {
			/** missing block CID */
			cid: string;
			/** block role */
			type: 'record';
			/** MST key (`collection/rkey`) */
			key: string;
	  }
	| {
			/** missing block CID */
			cid: string;
			/** block role */
			type: 'mst-node';
	  }
	| {
			/** missing block CID */
			cid: string;
			/** block role */
			type: 'commit';
	  };

/** root commit and its CID from a streamed repository CAR */
export interface StreamedRepoCommit {
	/** root commit CID */
	cid: CidLink;
	/** decoded root commit */
	commit: Commit;
}

/** streaming repository CAR reader */
export interface StreamedRepoReader {
	/** unresolved block references, populated once iteration finishes */
	readonly missingBlocks: readonly MissingBlockEntry[];

	/**
	 * resolves the root commit; callable before, during, or after iteration
	 *
	 * @returns root commit and its CID
	 * @throws {RepoError} if the CAR has no roots
	 * @throws {MissingBlockError} if the stream ends before the root commit arrives
	 * @throws {CommitVerificationError} if the root block is not a valid v3 commit
	 * @throws {BlockMismatchError} if a block does not match its CID
	 */
	commit(): Promise<StreamedRepoCommit>;

	/** disposes the underlying CAR stream reader and releases buffered blocks */
	dispose(): Promise<void>;

	/** disposes the underlying CAR stream reader and releases buffered blocks */
	[Symbol.asyncDispose](): Promise<void>;

	/**
	 * iterates over records as their blocks arrive (order is not guaranteed)
	 *
	 * @returns async iterator of {@link RepoEntry}
	 */
	[Symbol.asyncIterator](): AsyncIterator<RepoEntry>;
}

/**
 * creates a transform stream from repository CAR bytes to records
 *
 * @param options reader options
 * @returns transform stream pair
 */
export const repoEntryTransform = (
	options?: RepoReaderOptions,
): ReadableWritablePair<RepoEntry, Uint8Array> => {
	const transform = new TransformStream<Uint8Array, Uint8Array>();
	let repo: StreamedRepoReader | undefined;

	return {
		readable: new ReadableStream({
			async start(controller) {
				repo = fromStream(transform.readable, options);

				try {
					for await (const entry of repo) {
						controller.enqueue(entry);
					}

					await repo.dispose();

					controller.close();
				} catch (err) {
					controller.error(err);
				}
			},
			async cancel() {
				if (repo !== undefined) {
					await repo.dispose();
				}
			},
		}),
		writable: transform.writable,
	};
};

/**
 * reads a repository CAR from a byte stream
 *
 * yields records as blocks arrive (not necessarily in key order) and records unresolved references in
 * `missingBlocks` on EOF instead of throwing `MissingBlockError`. does not verify commit signatures or full
 * MST invariants.
 *
 * @param stream CAR byte stream
 * @param options reader options
 * @returns streaming repository reader
 * @throws {RepoError} if the CAR has no roots or an invalid CID during iteration
 * @throws {CommitVerificationError} if the root block is not a valid v3 commit during iteration
 * @throws {BlockMismatchError} if a block does not match its CID during iteration
 * @throws {VisitedCidError} if an MST node CID is visited more than once during iteration
 * @throws {InvalidMstNodeError} if an MST node is malformed or exceeds depth limits during iteration
 */
export const fromStream = (
	stream: ReadableStream<Uint8Array>,
	options?: RepoReaderOptions,
): StreamedRepoReader => {
	const car = CAR.fromStream(stream, options);
	const carIter = car[Symbol.asyncIterator]();

	const pending = new CidMap<EntryMeta[]>();
	// strict streamable CAR ordering is not yet required by the specifications.
	// under arbitrary block order, a single-pass reader cannot know when a
	// deduplicated record block will no longer be referenced.
	const strays = new CidMap<CarEntry>();
	const visitedNodes = new CidSet();
	// yield ready records before expanding more MST nodes, and expand nodes depth-first so a late-arriving
	// root cannot queue the entire tree's entries in memory at once
	const recordQueue = new Queue<RecordTask>();
	let topNode: NodeTask | null = null;
	let commitEntry: CarEntry | undefined;

	let missingBlocks: MissingBlockEntry[] = [];
	let rootCid: CidLink | undefined;
	let initialized = false;
	let eof = false;
	let disposed = false;

	let resolvedCommit: StreamedRepoCommit | undefined;
	let commitPromise: Promise<StreamedRepoCommit> | undefined;

	const disposeCar = async (): Promise<void> => {
		if (!disposed) {
			disposed = true;
			pending.clear();
			strays.clear();
			visitedNodes.clear();
			recordQueue.clear();
			topNode = null;
			commitEntry = undefined;
			await car.dispose();
		}
	};

	const schedule = (entry: CarEntry, meta: EntryMeta): void => {
		switch (meta.t) {
			case 0: {
				commitEntry = entry;
				break;
			}
			case 1: {
				topNode = { e: entry, d: meta.d, below: topNode };
				break;
			}
			case 2: {
				recordQueue.enqueue({ e: entry, k: meta.k });
				break;
			}
		}
	};

	const request = (link: CidLink, meta: EntryMeta): void => {
		const cid = assertDagCborCid(link);

		if (meta.t === 1) {
			if (meta.d > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${meta.d}`);
			}

			if (!visitedNodes.add(cid)) {
				throw new VisitedCidError(link.$link);
			}
		}

		const entry = strays.get(cid);
		if (entry !== undefined) {
			// keep record entries in strays so multiple keys sharing the same record CID can still resolve it;
			// see the comment on `strays` above for why this intentionally retains blocks until disposal
			if (meta.t !== 2) {
				strays.delete(cid);
			}
			schedule(entry, meta);
		} else {
			const metas = pending.get(cid);

			if (metas !== undefined) {
				metas.push(meta);
			} else {
				pending.set(cid, [meta]);
			}
		}
	};

	const initRoots = async (): Promise<void> => {
		if (initialized) {
			return;
		}
		initialized = true;

		const roots = await car.roots();
		if (roots.length < 1) {
			throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
		}

		rootCid = roots[0]!;
		request(rootCid, { t: 0 });
	};

	const pullBlock = async (): Promise<boolean> => {
		if (eof) {
			return false;
		}

		let next: IteratorResult<CarEntry>;
		try {
			next = await carIter.next();
		} catch (err) {
			if (err instanceof CAR.CarBlockMismatchError) {
				throw new BlockMismatchError(err.cid, err.actual);
			}
			throw err;
		}
		if (next.done) {
			eof = true;
			return false;
		}

		const entry = next.value;
		const cid = entry.cid.bytes;
		const metas = pending.get(cid);

		if (metas !== undefined) {
			pending.delete(cid);

			for (let i = 0, il = metas.length; i < il; i++) {
				schedule(entry, metas[i]!);
			}
		} else {
			strays.set(cid, entry);
		}

		return true;
	};

	const handleCommitTask = (entry: CarEntry): StreamedRepoCommit => {
		const cid = CID.toCidLink(entry.cid);
		const commit = decodeCommit(entry.bytes, cid);

		const result: StreamedRepoCommit = {
			cid,
			commit,
		};
		resolvedCommit = result;

		request(commit.data, { t: 1, d: 0 });
		return result;
	};

	const loadCommit = async (): Promise<StreamedRepoCommit> => {
		try {
			await initRoots();

			while (true) {
				if (resolvedCommit !== undefined) {
					return resolvedCommit;
				}

				if (commitEntry !== undefined) {
					const entry = commitEntry;
					commitEntry = undefined;
					return handleCommitTask(entry);
				}

				const hasMore = await pullBlock();
				if (!hasMore) {
					throw new MissingBlockError(rootCid!.$link, 'commit');
				}
			}
		} catch (err) {
			await disposeCar();
			throw err;
		}
	};

	return {
		get missingBlocks() {
			return missingBlocks;
		},

		commit(): Promise<StreamedRepoCommit> {
			if (resolvedCommit !== undefined) {
				return Promise.resolve(resolvedCommit);
			}

			return (commitPromise ??= loadCommit());
		},

		async dispose() {
			await disposeCar();
		},

		[Symbol.asyncDispose]() {
			return this.dispose();
		},

		async *[Symbol.asyncIterator]() {
			try {
				await initRoots();

				while (true) {
					while (true) {
						let rec: RecordTask | undefined;
						while ((rec = recordQueue.dequeue())) {
							const { collection, rkey } = parseMstKey(rec.k);
							yield new RepoEntry(collection, rkey, CID.toCidLink(rec.e.cid), rec.e);
						}

						if (commitEntry !== undefined) {
							const entry = commitEntry;
							commitEntry = undefined;
							handleCommitTask(entry);
							continue;
						}

						const nodeTask = topNode;
						if (nodeTask !== null) {
							topNode = nodeTask.below;

							const node = deserializeMstNode(nodeTask.e.bytes, false, nodeTask.e.cid);
							const keys = node.keys;
							const values = node.values;
							const subtrees = node.subtrees;
							const nextDepth = nodeTask.d + 1;

							// enqueue records left-to-right on the FIFO record queue
							for (let i = 0, il = keys.length; i < il; i++) {
								request(values[i]!, { t: 2, k: keys[i]! });
							}

							// push child subtrees right-to-left onto the LIFO stack so cached subtrees expand left-to-right
							for (let i = subtrees.length - 1; i >= 0; i--) {
								const next = subtrees[i]!;
								if (next !== null) {
									request(next, { t: 1, d: nextDepth });
								}
							}

							continue;
						}

						break;
					}

					const hasMore = await pullBlock();
					if (!hasMore) {
						break;
					}
				}

				{
					const missing: MissingBlockEntry[] = [];

					for (const [cid, metas] of pending.entries()) {
						for (let i = 0, il = metas.length; i < il; i++) {
							const meta = metas[i]!;

							switch (meta.t) {
								case 0: {
									missing.push({ cid, type: 'commit' });
									break;
								}
								case 1: {
									missing.push({ cid, type: 'mst-node' });
									break;
								}
								case 2: {
									missing.push({ cid, type: 'record', key: meta.k });
									break;
								}
							}
						}
					}

					missingBlocks = missing;
				}
			} finally {
				await disposeCar();
			}
		},
	};
};
