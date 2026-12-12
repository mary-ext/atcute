import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';

import { decodeCommit } from './commit.ts';
import { MissingBlockError, RepoError } from './errors.ts';
import { decodeNodeBlock } from './mst/internal.ts';
import { assertMstKey, parseMstKey } from './mst/key.ts';
import { RangeScan } from './mst/scan.ts';
import { Mst } from './mst/sync.ts';
import { BlockMap, assertDagCborCid, verifyBlockBytes } from './storage.ts';
import { type Commit, type CommitOp, RepoEntry, type RepoReaderOptions } from './types.ts';
import { CarBlockIndex } from './utils/car-index.ts';

export type { CommitOp };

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
 * @throws {RangeError} if the CAR is malformed or larger than 4 GiB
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
	const { roots, index } = CarBlockIndex.fromCar(blocks, { verifyBlocks: false });
	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	const readBlock = (cid: CidLink, role: string): Uint8Array => {
		const bytes = index.getBytes(assertDagCborCid(cid));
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

const createRecordEntry = (index: CarBlockIndex, key: string, cid: CidLink): RepoEntry => {
	const { collection, rkey } = parseMstKey(key);
	const slot = index.findSlot(assertDagCborCid(cid));
	if (slot < 0) {
		throw new MissingBlockError(cid.$link, 'record');
	}

	return new RepoEntry(collection, rkey, cid, { index, slot });
};

/**
 * creates a reader over an indexed CAR whose blocks have already been verified, or intentionally weren't
 *
 * @param index CAR block index
 * @param commit root commit
 * @param commitCid root commit CID
 * @param options reader options
 * @returns repository reader
 * @internal
 */
export const createRepoReader = (
	index: CarBlockIndex,
	commit: Commit,
	commitCid: CidLink,
	options: {
		/** skip validating that MST keys are at the right height when reading from the MST handle */
		trusted: boolean;
	},
): SyncRepoReader => {
	let blocks: BlockMap | undefined;
	let tree: Mst | undefined;

	return {
		commit,
		commitCid,

		get blocks(): BlockMap {
			return (blocks ??= BlockMap._fromCarIndex(index));
		},

		get tree(): Mst {
			return (tree ??= Mst.open(this.blocks, commit.data, {
				verifyBlocks: false,
				trusted: options.trusted,
			}));
		},

		*[Symbol.iterator](): IterableIterator<RepoEntry> {
			const scan = RangeScan.create(commit.data, undefined, { trusted: true })!;

			while (scan.pending !== null) {
				const cid = scan.pending;
				const bytes = index.getBytes(assertDagCborCid(cid));
				if (bytes === null) {
					throw new MissingBlockError(cid.$link, 'mst-node');
				}

				scan.enter(decodeNodeBlock(cid, bytes, { verifyBlocks: false, validateHeights: false }));

				let entry: [key: string, value: CidLink] | null;
				while ((entry = scan.next()) !== null) {
					yield createRecordEntry(index, entry[0], entry[1]);
				}
			}
		},
	};
};

/**
 * reads a repository CAR from a buffer
 *
 * does not verify the commit signature or that MST keys are at the right height; use `verifyRepo` for full
 * verification.
 *
 * @param buf CAR bytes
 * @param options reader options
 * @returns repository reader
 * @throws {RangeError} if the CAR is malformed or larger than 4 GiB
 * @throws {RepoError} if the CAR has no roots or fewer than 2 blocks
 * @throws {CommitVerificationError} if the root block is not a valid v3 commit
 * @throws {MissingBlockError} if the commit, an MST node, or a record block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 * @throws {InvalidMstNodeError} if an MST node is malformed, linked more than once, or exceeds depth limits
 *   during iteration
 */
export const fromUint8Array = (buf: Uint8Array, options?: RepoReaderOptions): SyncRepoReader => {
	const { roots, index, blockCount } = CarBlockIndex.fromCar(buf, options);

	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	// [commit, mst node, record?]
	if (blockCount < 2) {
		throw new RepoError(`expected at least 2 blocks in the archive; got=${blockCount}`);
	}

	const commitCid = roots[0]!;
	const commitBytes = index.getBytes(assertDagCborCid(commitCid));
	if (commitBytes === null) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	const commit = decodeCommit(commitBytes, commitCid);

	return createRepoReader(index, commit, commitCid, { trusted: false });
};
