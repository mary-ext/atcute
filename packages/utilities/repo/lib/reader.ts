import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';

import { decodeCommit } from './commit.ts';
import { InvalidMstNodeError, MissingBlockError, RepoError, VisitedCidError } from './errors.ts';
import { MAX_MST_DEPTH, assertMstKey, parseMstKey } from './mst/key.ts';
import { deserializeMstNode } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import { BlockMap, assertDagCborCid, verifyBlockBytes } from './storage.ts';
import { type Commit, type CommitOp, RepoEntry, type RepoReaderOptions } from './types.ts';
import { type CarBlockLookup, openCarLookup } from './utils/car-index.ts';
import { CidSet } from './utils/cid-set.ts';

export type { CommitOp };

interface WalkFrame {
	keys: readonly string[];
	values: readonly CidLink[];
	subtrees: readonly (CidLink | null)[];
	idx: number;
	depth: number;
	parent: WalkFrame | null;
}

/** options for {@link readCommitOps} */
export interface ReadCommitOpsOptions {
	/** CAR slice bytes from a `#commit` event */
	blocks: Uint8Array;
	/** operations from the `#commit` event */
	ops: readonly CommitOp[];
	/**
	 * verify accessed blocks against their CIDs
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
}

/** decoded operation returned by {@link readCommitOps} */
export type DecodedRecordOp =
	| {
			action: 'create';
			/** MST key (`collection/rkey`) */
			path: string;
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** created record CID */
			cid: CidLink;
			/** raw DAG-CBOR record bytes */
			bytes: Uint8Array;
			/** decoded record */
			record: unknown;
	  }
	| {
			action: 'update';
			/** MST key (`collection/rkey`) */
			path: string;
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** updated record CID */
			cid: CidLink;
			/** previous record CID, if present in the event */
			prev?: CidLink | null;
			/** raw DAG-CBOR record bytes */
			bytes: Uint8Array;
			/** decoded record */
			record: unknown;
	  }
	| {
			action: 'delete';
			/** MST key (`collection/rkey`) */
			path: string;
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** record CID */
			cid: null;
			/** deleted record CID, if present in the event */
			prev?: CidLink | null;
			/** raw DAG-CBOR record bytes */
			bytes: null;
			/** decoded record */
			record: undefined;
	  };

/** result returned by {@link readCommitOps} */
export interface ReadCommitOpsResult {
	/** decoded root commit */
	commit: Commit;
	/** root commit CID */
	cid: CidLink;
	/** decoded operations */
	ops: DecodedRecordOp[];
}

/**
 * decodes the commit and record ops from a `#commit` CAR slice without signature or MST verification
 *
 * only reads the commit block and record blocks referenced by `ops`; use `verifyInductiveCommit` for full
 * verification.
 *
 * @param options decode options
 * @returns decoded commit, commit CID, and operations
 * @throws {RepoError} if the CAR has no roots or an op is malformed
 * @throws {CommitVerificationError} if the root block is not a valid v3 commit
 * @throws {InvalidMstKeyError} if an op path is invalid
 * @throws {MissingBlockError} if the commit or a referenced record block is missing
 * @throws {BlockMismatchError} if an accessed block does not match its CID
 */
export const readCommitOps = ({
	blocks,
	ops,
	verifyBlocks = true,
}: ReadCommitOpsOptions): ReadCommitOpsResult => {
	const { roots, lookup } = openCarLookup(blocks, { verifyBlocks: false });
	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	const readBlock = (cid: CidLink, role: string): Uint8Array => {
		const bytes = lookup.getBytes(assertDagCborCid(cid));
		if (bytes === null) {
			throw new MissingBlockError(cid.$link, role);
		}

		if (verifyBlocks) {
			verifyBlockBytes(cid, bytes);
		}

		return bytes;
	};

	const commitCid = roots[0]!;
	const commit = decodeCommit(readBlock(commitCid, 'commit'), commitCid);
	const decodedOps: DecodedRecordOp[] = [];

	for (let i = 0, len = ops.length; i < len; i++) {
		const op = ops[i]!;
		const path = op.path;
		assertMstKey(path);
		const { collection, rkey } = parseMstKey(path);

		switch (op.action) {
			case 'create':
			case 'update': {
				if (op.cid === null) {
					throw new RepoError(`invalid ${op.action} op; path=${path}`);
				}

				const recordBytes = readBlock(op.cid, 'record');
				const record = CBOR.decode(recordBytes);

				if (op.action === 'create') {
					decodedOps.push({
						action: 'create',
						path,
						collection,
						rkey,
						cid: op.cid,
						bytes: recordBytes,
						record,
					});
				} else {
					decodedOps.push({
						action: 'update',
						path,
						collection,
						rkey,
						cid: op.cid,
						prev: op.prev,
						bytes: recordBytes,
						record,
					});
				}
				break;
			}
			case 'delete': {
				decodedOps.push({
					action: 'delete',
					path,
					collection,
					rkey,
					cid: null,
					prev: op.prev,
					bytes: null,
					record: undefined,
				});
				break;
			}
			default: {
				throw new RepoError(`unknown op action; action=${String(op.action)}`);
			}
		}
	}

	return {
		commit,
		cid: commitCid,
		ops: decodedOps,
	};
};

/** synchronous repository CAR reader */
export interface SyncRepoReader {
	/** root commit */
	readonly commit: Commit;
	/** root commit CID */
	readonly commitCid: CidLink;
	/** indexed block map for the CAR */
	readonly blocks: BlockMap;
	/** MST handle rooted at `commit.data` */
	readonly tree: Mst;

	/**
	 * iterates over all records in ascending key order
	 *
	 * @returns iterator of {@link RepoEntry}
	 */
	[Symbol.iterator](): IterableIterator<RepoEntry>;
}

const createRecordEntry = (lookup: CarBlockLookup, key: string, cid: CidLink): RepoEntry => {
	const slash = key.indexOf('/');
	const cidBytes = assertDagCborCid(cid);
	const carEntry = lookup.getCarEntry(cidBytes);
	if (carEntry === undefined) {
		throw new MissingBlockError(cid.$link, 'record');
	}

	return new RepoEntry(key.slice(0, slash), key.slice(slash + 1), cid, carEntry);
};

/**
 * reads a repository CAR from a buffer
 *
 * does not verify the commit signature or full MST invariants; use `verifyRepo` for full verification.
 *
 * @param buf CAR bytes
 * @param options reader options
 * @returns repository reader
 * @throws {RepoError} if the CAR has no roots or fewer than 2 blocks
 * @throws {CommitVerificationError} if the root block is not a valid v3 commit
 * @throws {MissingBlockError} if the commit, an MST node, or a record block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 * @throws {VisitedCidError} if an MST node CID is visited more than once during iteration
 * @throws {InvalidMstNodeError} if an MST node is malformed or exceeds depth limits during iteration
 */
export const fromUint8Array = (buf: Uint8Array, options?: RepoReaderOptions): SyncRepoReader => {
	const { roots, lookup, blockCount } = openCarLookup(buf, options);

	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	// [commit, mst node, record?]
	if (blockCount < 2) {
		throw new RepoError(`expected at least 2 blocks in the archive; got=${blockCount}`);
	}

	const commitCid = roots[0]!;
	const commitBytes = lookup.getBytes(assertDagCborCid(commitCid));
	if (commitBytes === null) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	const commit = decodeCommit(commitBytes, commitCid);

	let blocks: BlockMap | undefined;
	let tree: Mst | undefined;

	return {
		commit,
		commitCid,

		get blocks(): BlockMap {
			return (blocks ??= BlockMap._fromCarLookup(lookup));
		},

		get tree(): Mst {
			// blocks were already verified (or intentionally skipped) during `openCarLookup`
			return (tree ??= Mst.open(this.blocks, commit.data, { verifyBlocks: false }));
		},

		*[Symbol.iterator](): IterableIterator<RepoEntry> {
			const visited = new CidSet();
			let top: WalkFrame | null = null;

			const loadNode = (link: CidLink, d: number) => {
				if (d > MAX_MST_DEPTH) {
					throw new InvalidMstNodeError(`mst is too deep; depth=${d}`);
				}

				const cidBytes = assertDagCborCid(link);
				if (!visited.add(cidBytes)) {
					throw new VisitedCidError(link.$link);
				}

				const bytes = lookup.getBytes(cidBytes);
				if (bytes === null) {
					throw new MissingBlockError(link.$link, 'mst-node');
				}

				return deserializeMstNode(bytes, false, link);
			};

			const descend = (link: CidLink, curDepth: number): void => {
				let cur: CidLink | null = link;
				let d = curDepth;

				while (cur !== null) {
					const node = loadNode(cur, d);
					top = {
						keys: node.keys,
						values: node.values,
						subtrees: node.subtrees,
						idx: 0,
						depth: d,
						parent: top,
					};
					cur = node.subtrees[0]!;
					d++;
				}
			};

			descend(commit.data, 0);

			while (top !== null) {
				const frame: WalkFrame = top;
				const i = frame.idx;
				if (i >= frame.keys.length) {
					top = frame.parent;
					continue;
				}

				frame.idx = i + 1;
				yield createRecordEntry(lookup, frame.keys[i]!, frame.values[i]!);

				const right = frame.subtrees[i + 1]!;
				if (right !== null) {
					descend(right, frame.depth + 1);
				}
			}
		},
	};
};
