import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';

import { type CommitSigner, decodeCommit, encodeCommit, signCommit } from './commit.ts';
import { InvalidSwapError, MissingBlockError, RepoError } from './errors.ts';
import { AsyncMst } from './mst/async.ts';
import { isSameCidLink } from './mst/internal.ts';
import { assertMstKey } from './mst/key.ts';
import { EMPTY_NODE_CID, MSTNode } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import type { MstOptions } from './mst/types.ts';
import { type AsyncBlockSource, BlockMap, type SyncBlockSource, verifyBlockBytes } from './storage.ts';
import type { Commit } from './types.ts';
import { CidMap } from './utils/cid-map.ts';

/** write operation passed to {@link stageWrites}, {@link stageWritesAsync}, or {@link prepareCommit} */
export type RepoWriteOp =
	| {
			type: 'create';
			/** record collection NSID */
			collection: string;
			/** record key */
			rkey: string;
			/** record data to DAG-CBOR encode */
			record: unknown;
	  }
	| {
			type: 'update';
			/** record collection NSID */
			collection: string;
			/** record key */
			rkey: string;
			/** replacement record data to DAG-CBOR encode */
			record: unknown;
			/** optional expected prior record CID; throws {@link InvalidSwapError} on mismatch */
			swapRecord?: CidLink;
	  }
	| {
			type: 'delete';
			/** record collection NSID */
			collection: string;
			/** record key */
			rkey: string;
			/** optional expected prior record CID; throws {@link InvalidSwapError} on mismatch */
			swapRecord?: CidLink;
	  };

/** resolved operation with `cid` and `prev` populated for Sync v1.1 firehose `#commit` events */
export type PreparedRepoOp =
	| {
			action: 'create';
			/** full repo path (`collection/rkey`) */
			path: string;
			/** CID of the created record */
			cid: CidLink;
			/** always null for creates */
			prev: null;
	  }
	| {
			action: 'update';
			/** full repo path (`collection/rkey`) */
			path: string;
			/** CID of the updated record */
			cid: CidLink;
			/** CID of the previous record */
			prev: CidLink;
	  }
	| {
			action: 'delete';
			/** full repo path (`collection/rkey`) */
			path: string;
			/** always null for deletes */
			cid: null;
			/** CID of the deleted record */
			prev: CidLink;
	  };

/** result of staging writes against an MST prior to commit signing */
export interface StagedCommit {
	/** new MST root CID */
	data: CidLink;
	/** previous MST root CID (`null` for genesis commits) */
	prevData: CidLink | null;
	/** resolved Sync v1.1 operations (no-op updates with identical CIDs are omitted) */
	ops: PreparedRepoOp[];
	/** new MST and record blocks to persist (caller adds the signed commit block after signing) */
	newBlocks: BlockMap;
	/** replaced MST node CIDs eligible for garbage collection (always unique to tree shape) */
	removedNodes: CidLink[];
	/**
	 * replaced or deleted record CIDs, kept separate from `removedNodes` so non-refcounting stores can check
	 * whether another key still references the same record CID before deleting
	 */
	removedLeaves: CidLink[];
	/** order-independent Sync v1.1 covering proof blocks for all modified keys plus new record blocks */
	relevantBlocks: BlockMap;
}

/** options for synchronous {@link stageWrites} */
export interface StageWritesOptions extends MstOptions {
	/** synchronous read-only block source holding existing MST blocks */
	blocks: SyncBlockSource;
	/** previous MST root CID, or `null` for an initial genesis commit */
	prevData: CidLink | null;
	/** write operations to apply */
	writes: readonly RepoWriteOp[];
}

/** options for asynchronous {@link stageWritesAsync} */
export interface StageWritesAsyncOptions extends MstOptions {
	/** asynchronous read-only block source holding existing MST blocks */
	blocks: AsyncBlockSource;
	/** previous MST root CID, or `null` for an initial genesis commit */
	prevData: CidLink | null;
	/** write operations to apply */
	writes: readonly RepoWriteOp[];
}

/** options for all-in-one {@link prepareCommit} */
export interface PrepareCommitOptions extends MstOptions {
	/** DID of the repository owner */
	did: string;
	/** monotonically increasing revision TID */
	rev: string;
	/** previous MST root CID, or `null` for an initial genesis commit */
	prevData: CidLink | null;
	/** synchronous or asynchronous block source holding existing MST blocks */
	blocks: SyncBlockSource | AsyncBlockSource;
	/** write operations to apply */
	writes: readonly RepoWriteOp[];
	/** signer for the commit */
	signer: CommitSigner;
}

/** signed and encoded commit ready for persistence and firehose broadcast */
export interface PreparedCommit extends StagedCommit {
	/** signed commit object */
	commit: Commit;
	/** CID link of the signed commit */
	cid: CidLink;
	/** DAG-CBOR-encoded bytes of the signed commit */
	commitBytes: Uint8Array<ArrayBuffer>;
}

/** options for synchronous {@link buildRecordProofCar} */
export interface BuildRecordProofCarOptions extends MstOptions {
	/** synchronous block source holding MST nodes and record blocks */
	blocks: SyncBlockSource;
	/** DAG-CBOR bytes of the signed commit block */
	commitBytes: Uint8Array;
	/** collection of the target record */
	collection: string;
	/** record key of the target record */
	rkey: string;
}

/** options for asynchronous {@link buildRecordProofCarAsync} */
export interface BuildRecordProofCarAsyncOptions extends MstOptions {
	/** asynchronous block source holding MST nodes and record blocks */
	blocks: AsyncBlockSource;
	/** DAG-CBOR bytes of the signed commit block */
	commitBytes: Uint8Array;
	/** collection of the target record */
	collection: string;
	/** record key of the target record */
	rkey: string;
}

/**
 * synchronously stages repository writes against an MST without writing to the underlying block source.
 *
 * pair with {@link signCommit} and {@link encodeCommit} when persisting inside synchronous database
 * transactions (e.g. SQLite / Durable Objects).
 *
 * @param options block source, previous MST root, and write operations
 * @returns staged MST/record blocks, Sync v1.1 covering proof blocks, ops, and GC lists
 * @throws {InvalidMstKeyError} if any `collection/rkey` is invalid
 * @throws {InvalidSwapError} if a `create` target already exists or a `swapRecord` precondition fails
 * @throws {RepoError} if duplicate paths appear in `writes` or an `update`/`delete` targets a missing record
 */
export const stageWrites = ({
	blocks,
	prevData,
	writes,
	verifyBlocks,
	trusted,
	cacheSize,
}: StageWritesOptions): StagedCommit => {
	const mstOptions: MstOptions = { verifyBlocks, trusted, cacheSize };
	const base = prevData !== null ? Mst.open(blocks, prevData, mstOptions) : Mst.empty(blocks, mstOptions);

	let next = base;
	const ops: PreparedRepoOp[] = [];
	const recordBlocks = new BlockMap();
	const removedLeavesMap = new CidMap<CidLink>();
	const seenPaths = new Set<string>();

	for (let i = 0, len = writes.length; i < len; i++) {
		const op = writes[i]!;
		const path = `${op.collection}/${op.rkey}`;
		assertMstKey(path);

		if (seenPaths.has(path)) {
			throw new RepoError(`duplicate write path in commit; path=${path}`);
		}
		seenPaths.add(path);

		const resolved = resolveWriteOp(op, path, next.get(path), recordBlocks, removedLeavesMap);
		switch (resolved.kind) {
			case 'set': {
				next = next.set(path, resolved.cid);
				ops.push(resolved.op);
				break;
			}
			case 'delete': {
				next = next.delete(path);
				ops.push(resolved.op);
				break;
			}
			case 'noop': {
				break;
			}
		}
	}

	const diff = base.diff(next);
	const relevantBlocks = new BlockMap();

	if (ops.length > 0) {
		for (let i = 0, len = ops.length; i < len; i++) {
			const covering = next.coveringProof(ops[i]!.path);
			for (const [cid, bytes] of covering.entries()) {
				relevantBlocks.set(cid, bytes);
			}
		}
	}

	return finalizeStagedCommit(
		next.root,
		prevData,
		ops,
		diff.newBlocks,
		prevData === null ? [] : diff.removedNodes,
		relevantBlocks,
		recordBlocks,
		removedLeavesMap,
	);
};

/**
 * asynchronously stages repository writes against an {@link AsyncMst} without writing to the underlying block
 * source.
 *
 * @param options async block source, previous MST root, and write operations
 * @returns staged MST/record blocks, Sync v1.1 covering proof blocks, ops, and GC lists
 * @throws {InvalidMstKeyError} if any `collection/rkey` is invalid
 * @throws {InvalidSwapError} if a `create` target already exists or a `swapRecord` precondition fails
 * @throws {RepoError} if duplicate paths appear in `writes` or an `update`/`delete` targets a missing record
 */
export const stageWritesAsync = async ({
	blocks,
	prevData,
	writes,
	verifyBlocks,
	trusted,
	cacheSize,
}: StageWritesAsyncOptions): Promise<StagedCommit> => {
	const mstOptions: MstOptions = { verifyBlocks, trusted, cacheSize };
	const base =
		prevData !== null ? AsyncMst.open(blocks, prevData, mstOptions) : AsyncMst.empty(blocks, mstOptions);

	let next = base;
	const ops: PreparedRepoOp[] = [];
	const recordBlocks = new BlockMap();
	const removedLeavesMap = new CidMap<CidLink>();
	const seenPaths = new Set<string>();

	for (let i = 0, len = writes.length; i < len; i++) {
		const op = writes[i]!;
		const path = `${op.collection}/${op.rkey}`;
		assertMstKey(path);

		if (seenPaths.has(path)) {
			throw new RepoError(`duplicate write path in commit; path=${path}`);
		}
		seenPaths.add(path);

		const resolved = resolveWriteOp(op, path, await next.get(path), recordBlocks, removedLeavesMap);
		switch (resolved.kind) {
			case 'set': {
				next = await next.set(path, resolved.cid);
				ops.push(resolved.op);
				break;
			}
			case 'delete': {
				next = await next.delete(path);
				ops.push(resolved.op);
				break;
			}
			case 'noop': {
				break;
			}
		}
	}

	const diff = await base.diff(next);
	const relevantBlocks = new BlockMap();

	if (ops.length > 0) {
		const proofs = await Promise.all(ops.map((op) => next.coveringProof(op.path)));
		for (let i = 0, len = proofs.length; i < len; i++) {
			for (const [cid, bytes] of proofs[i]!.entries()) {
				relevantBlocks.set(cid, bytes);
			}
		}
	}

	return finalizeStagedCommit(
		next.root,
		prevData,
		ops,
		diff.newBlocks,
		prevData === null ? [] : diff.removedNodes,
		relevantBlocks,
		recordBlocks,
		removedLeavesMap,
	);
};

/**
 * all-in-one helper that stages writes (supporting both sync and async block sources), signs the v3 commit,
 * encodes it, and includes the commit block in both `newBlocks` and `relevantBlocks`
 *
 * @param options commit metadata, block source, writes, and signer
 * @returns signed and encoded commit plus all staged blocks, ops, and GC lists
 */
export const prepareCommit = async ({
	did,
	rev,
	prevData,
	blocks,
	writes,
	signer,
	verifyBlocks,
	trusted,
	cacheSize,
}: PrepareCommitOptions): Promise<PreparedCommit> => {
	const asyncBlocks: AsyncBlockSource = {
		async get(cid) {
			return await blocks.get(cid);
		},
		getMany: 'getMany' in blocks && blocks.getMany !== undefined ? blocks.getMany.bind(blocks) : undefined,
	};

	const staged = await stageWritesAsync({
		blocks: asyncBlocks,
		prevData,
		writes,
		verifyBlocks,
		trusted,
		cacheSize,
	});

	const commit = await signCommit(
		{
			version: 3,
			did,
			data: staged.data,
			rev,
			prev: null,
		},
		signer,
	);
	const { cid, bytes: commitBytes } = encodeCommit(commit);

	staged.newBlocks.set(cid, commitBytes);
	staged.relevantBlocks.set(cid, commitBytes);

	return {
		...staged,
		commit,
		cid,
		commitBytes,
	};
};

/**
 * synchronously builds a CAR v1 inclusion or exclusion proof for `collection/rkey` (as served by
 * `com.atproto.sync.getRecord`). includes the commit block, MST path blocks, and the record block when
 * present.
 *
 * @param options block source, signed commit bytes, and target record coordinates
 * @returns serialized CAR v1 proof bytes
 * @throws {CommitVerificationError} if `commitBytes` is not a valid v3 commit
 * @throws {MissingBlockError} if a required MST node or record block is missing from `blocks`
 * @throws {BlockMismatchError} if block verification is enabled and a block fails hash verification
 */
export const buildRecordProofCar = ({
	blocks,
	commitBytes,
	collection,
	rkey,
	verifyBlocks,
	trusted,
	cacheSize,
}: BuildRecordProofCarOptions): Uint8Array<ArrayBuffer> => {
	const commit = decodeCommit(commitBytes);
	const commitCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, commitBytes));

	const tree = Mst.open(blocks, commit.data, { verifyBlocks, trusted, cacheSize });
	const { value, blocks: proofBlocks } = tree.proof(`${collection}/${rkey}`);

	proofBlocks.set(commitCid, commitBytes);

	if (value !== null) {
		const recordBytes = blocks.get(value);
		if (recordBytes === null) {
			throw new MissingBlockError(value.$link, 'record');
		}
		if (verifyBlocks ?? true) {
			verifyBlockBytes(value, recordBytes);
		}
		proofBlocks.set(value, recordBytes);
	}

	return CAR.writeCar([commitCid], proofBlocks);
};

/**
 * asynchronously builds a CAR v1 inclusion or exclusion proof for `collection/rkey` (as served by
 * `com.atproto.sync.getRecord`). includes the commit block, MST path blocks, and the record block when
 * present.
 *
 * @param options async block source, signed commit bytes, and target record coordinates
 * @returns serialized CAR v1 proof bytes
 * @throws {CommitVerificationError} if `commitBytes` is not a valid v3 commit
 * @throws {MissingBlockError} if a required MST node or record block is missing from `blocks`
 * @throws {BlockMismatchError} if block verification is enabled and a block fails hash verification
 */
export const buildRecordProofCarAsync = async ({
	blocks,
	commitBytes,
	collection,
	rkey,
	verifyBlocks,
	trusted,
	cacheSize,
}: BuildRecordProofCarAsyncOptions): Promise<Uint8Array<ArrayBuffer>> => {
	const commit = decodeCommit(commitBytes);
	const commitCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, commitBytes));

	const tree = AsyncMst.open(blocks, commit.data, { verifyBlocks, trusted, cacheSize });
	const { value, blocks: proofBlocks } = await tree.proof(`${collection}/${rkey}`);

	proofBlocks.set(commitCid, commitBytes);

	if (value !== null) {
		const recordBytes = await blocks.get(value);
		if (recordBytes === null) {
			throw new MissingBlockError(value.$link, 'record');
		}
		if (verifyBlocks ?? true) {
			verifyBlockBytes(value, recordBytes);
		}
		proofBlocks.set(value, recordBytes);
	}

	return CAR.writeCar([commitCid], proofBlocks);
};

// #region internal helpers

type ResolvedWrite =
	| { kind: 'set'; cid: CidLink; op: PreparedRepoOp }
	| { kind: 'delete'; op: PreparedRepoOp }
	| { kind: 'noop' };

const resolveWriteOp = (
	op: RepoWriteOp,
	path: string,
	currentCid: CidLink | null,
	recordBlocks: BlockMap,
	removedLeavesMap: CidMap<CidLink>,
): ResolvedWrite => {
	switch (op.type) {
		case 'create': {
			if (currentCid !== null) {
				throw new InvalidSwapError(null, currentCid.$link, path);
			}

			const recordBytes = CBOR.encode(op.record);
			const recordCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, recordBytes));

			recordBlocks.set(recordCid, recordBytes);
			return {
				kind: 'set',
				cid: recordCid,
				op: { action: 'create', path, cid: recordCid, prev: null },
			};
		}
		case 'update': {
			if (op.swapRecord !== undefined) {
				if (currentCid === null || !isSameCidLink(currentCid, op.swapRecord)) {
					throw new InvalidSwapError(op.swapRecord.$link, currentCid?.$link ?? null, path);
				}
			} else if (currentCid === null) {
				throw new RepoError(`cannot update nonexistent record; key=${path}`);
			}

			const recordBytes = CBOR.encode(op.record);
			const recordCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, recordBytes));

			if (isSameCidLink(currentCid, recordCid)) {
				return { kind: 'noop' };
			}

			recordBlocks.set(recordCid, recordBytes);
			removedLeavesMap.set(CID.toLinkBytes(currentCid), currentCid);
			return {
				kind: 'set',
				cid: recordCid,
				op: { action: 'update', path, cid: recordCid, prev: currentCid },
			};
		}
		case 'delete': {
			if (op.swapRecord !== undefined) {
				if (currentCid === null || !isSameCidLink(currentCid, op.swapRecord)) {
					throw new InvalidSwapError(op.swapRecord.$link, currentCid?.$link ?? null, path);
				}
			} else if (currentCid === null) {
				throw new RepoError(`cannot delete nonexistent record; key=${path}`);
			}

			removedLeavesMap.set(CID.toLinkBytes(currentCid), currentCid);
			return {
				kind: 'delete',
				op: { action: 'delete', path, cid: null, prev: currentCid },
			};
		}
	}
};

const finalizeStagedCommit = (
	data: CidLink,
	prevData: CidLink | null,
	ops: PreparedRepoOp[],
	newBlocks: BlockMap,
	removedNodes: CidLink[],
	relevantBlocks: BlockMap,
	recordBlocks: BlockMap,
	removedLeavesMap: CidMap<CidLink>,
): StagedCommit => {
	if (ops.length === 0 && prevData === null) {
		// initial 0-record commit must still persist and emit the canonical empty MST root
		const emptyBytes = MSTNode.empty().bytes;
		newBlocks.set(EMPTY_NODE_CID, emptyBytes);
		relevantBlocks.set(EMPTY_NODE_CID, emptyBytes);
	}

	for (const [cid, bytes] of recordBlocks.entries()) {
		newBlocks.set(cid, bytes);
		relevantBlocks.set(cid, bytes);
		// if a deleted/replaced record CID was also created in the same commit, it is still live
		removedLeavesMap.delete(CID.toLinkBytes(cid));
	}

	const removedLeaves: CidLink[] = [];
	for (const [, cid] of removedLeavesMap.rawEntries()) {
		removedLeaves.push(cid);
	}

	return {
		data,
		prevData,
		ops,
		newBlocks,
		removedNodes,
		removedLeaves,
		relevantBlocks,
	};
};

// #endregion
