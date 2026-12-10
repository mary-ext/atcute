import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { Queue } from '@mary-ext/ds-queue';

import {
	CommitVerificationError,
	InvalidMstNodeError,
	MissingBlockError,
	RepoError,
	VisitedCidError,
} from './errors.ts';
import { MAX_MST_DEPTH, MAX_NODE_ENTRIES, decodeMstKey, parseMstKey } from './mst/key.ts';
import { isNodeData } from './mst/types.ts';
import { assertDagCborCid } from './storage.ts';
import { type Commit, RepoEntry, type RepoReaderOptions, isCommit } from './types.ts';
import { CidMap } from './utils/cid-map.ts';
import { CidSet } from './utils/cid-set.ts';

type EntryMeta = { t: 0 } | { t: 1; d: number } | { t: 2; k: string };

type Task = {
	e: CarEntry;
	m: EntryMeta;
};

/** block referenced by the repository but absent from the stream */
export type MissingBlockEntry =
	| {
			cid: string;
			type: 'record';
			key: string;
	  }
	| {
			cid: string;
			type: 'mst-node';
	  }
	| {
			cid: string;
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
	/** blocks referenced by the repository that were absent from the stream */
	readonly missingBlocks: readonly MissingBlockEntry[];

	/**
	 * resolves the root commit; may be called before, during, or after iteration
	 *
	 * @returns root commit and its CID
	 * @throws {MissingBlockError} if the stream ends before the root commit arrives
	 * @throws {CommitVerificationError} if the root block is not a valid commit
	 */
	commit(): Promise<StreamedRepoCommit>;

	/** disposes the underlying CAR stream reader */
	dispose(): Promise<void>;

	[Symbol.asyncDispose](): Promise<void>;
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
 * reads a repository CAR from a stream
 *
 * @param stream CAR archive byte stream
 * @param options reader options
 * @returns streaming repository reader
 * @throws {RepoError} if the repository structure is invalid
 * @throws {CAR.CarBlockMismatchError} if a block does not match its CID
 */
export const fromStream = (
	stream: ReadableStream<Uint8Array>,
	options?: RepoReaderOptions,
): StreamedRepoReader => {
	const car = CAR.fromStream(stream, options);
	const carIter = car[Symbol.asyncIterator]();

	const pending = new CidMap<EntryMeta[]>();
	const strays = new CidMap<CarEntry>();
	const visitedNodes = new CidSet();
	const queue = new Queue<Task>();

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
			await car.dispose();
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
			// keep record entries in strays so multiple keys sharing the same record CID can still resolve it
			if (meta.t !== 2) {
				strays.delete(cid);
			}
			queue.enqueue({ e: entry, m: meta });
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

		const next = await carIter.next();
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
				queue.enqueue({ e: entry, m: metas[i]! });
			}
		} else {
			strays.set(cid, entry);
		}

		return true;
	};

	const handleCommitTask = (entry: CarEntry): StreamedRepoCommit => {
		const commit = CBOR.decode(entry.bytes);
		if (!isCommit(commit)) {
			throw new CommitVerificationError(`expected commit block; cid=${CID.toString(entry.cid)}`);
		}

		const result: StreamedRepoCommit = {
			cid: CID.toCidLink(entry.cid),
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

				const task = queue.dequeue();
				if (task !== undefined) {
					// before the commit is processed, only the root commit task (t === 0) can be queued
					return handleCommitTask(task.e);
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
					let task: Task | undefined;
					while ((task = queue.dequeue())) {
						const { e: entry, m: meta } = task;

						switch (meta.t) {
							case 0: {
								handleCommitTask(entry);
								break;
							}
							case 1: {
								const node = CBOR.decode(entry.bytes);
								if (!isNodeData(node)) {
									throw new InvalidMstNodeError(`expected mst node block`, CID.toString(entry.cid));
								}

								const entries = node.e;
								const left = node.l;

								if (entries.length > MAX_NODE_ENTRIES) {
									throw new InvalidMstNodeError(
										`mst node has too many entries; count=${entries.length}`,
										CID.toString(entry.cid),
									);
								}

								const nextDepth = meta.d + 1;
								let lastKey = '';

								if (left !== null) {
									request(left, { t: 1, d: nextDepth });
								}

								for (let i = 0, il = entries.length; i < il; i++) {
									const treeEntry = entries[i]!;
									const next = treeEntry.t;

									const key = decodeMstKey(lastKey, treeEntry);
									lastKey = key;

									request(treeEntry.v, { t: 2, k: key });

									if (next !== null) {
										request(next, { t: 1, d: nextDepth });
									}
								}

								break;
							}
							case 2: {
								const { collection, rkey } = parseMstKey(meta.k);

								yield new RepoEntry(collection, rkey, CID.toCidLink(entry.cid), entry);
								break;
							}
						}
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
