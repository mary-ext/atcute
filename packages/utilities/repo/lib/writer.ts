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
import type { MstOptions, MstWriteOp } from './mst/types.ts';
import { type AsyncBlockSource, BlockMap, type SyncBlockSource, verifyBlockBytes } from './storage.ts';
import type { Commit } from './types.ts';
import { CidMap } from './utils/cid-map.ts';

/** write operation for {@link stageWrites}, {@link stageWritesAsync}, or {@link prepareCommit} */
export type RepoWriteOp =
	| {
			type: 'create';
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** record data */
			record: unknown;
	  }
	| {
			type: 'update';
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** record data */
			record: unknown;
			/** expected previous record CID */
			swapRecord?: CidLink;
	  }
	| {
			type: 'delete';
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** expected previous record CID */
			swapRecord?: CidLink;
	  };

/** resolved operation for Sync v1.1 `#commit` events */
export type PreparedRepoOp =
	| {
			action: 'create';
			/** MST key (`collection/rkey`) */
			path: string;
			/** created record CID */
			cid: CidLink;
			/** previous record CID */
			prev: null;
	  }
	| {
			action: 'update';
			/** MST key (`collection/rkey`) */
			path: string;
			/** updated record CID */
			cid: CidLink;
			/** previous record CID */
			prev: CidLink;
	  }
	| {
			action: 'delete';
			/** MST key (`collection/rkey`) */
			path: string;
			/** record CID */
			cid: null;
			/** deleted record CID */
			prev: CidLink;
	  };

/** result of staging writes against an MST */
export interface StagedCommit {
	/** new MST root CID */
	data: CidLink;
	/** previous MST root CID, or null for a genesis commit */
	prevData: CidLink | null;
	/** resolved operations (no-op updates are omitted) */
	ops: PreparedRepoOp[];
	/** new MST and record blocks */
	newBlocks: BlockMap;
	/** replaced MST node CIDs */
	removedNodes: CidLink[];
	/** replaced or deleted record CIDs (may still be referenced by other keys) */
	removedLeaves: CidLink[];
	/** covering proof blocks and new record blocks */
	relevantBlocks: BlockMap;
}

/** options for {@link stageWrites} */
export interface StageWritesOptions extends MstOptions {
	/** block source holding existing MST blocks */
	blocks: SyncBlockSource;
	/** previous MST root CID, or null for a genesis commit */
	prevData: CidLink | null;
	/** write operations to apply */
	writes: readonly RepoWriteOp[];
}

/** options for {@link stageWritesAsync} */
export interface StageWritesAsyncOptions extends MstOptions {
	/** async block source holding existing MST blocks */
	blocks: AsyncBlockSource;
	/** previous MST root CID, or null for a genesis commit */
	prevData: CidLink | null;
	/** write operations to apply */
	writes: readonly RepoWriteOp[];
}

/** options for {@link prepareCommit} */
export interface PrepareCommitOptions extends MstOptions {
	/** repository owner DID */
	did: string;
	/** revision TID */
	rev: string;
	/** previous MST root CID, or null for a genesis commit */
	prevData: CidLink | null;
	/** block source holding existing MST blocks */
	blocks: SyncBlockSource | AsyncBlockSource;
	/** write operations to apply */
	writes: readonly RepoWriteOp[];
	/** commit signer */
	signer: CommitSigner;
}

/** signed and encoded commit with staged blocks and ops */
export interface PreparedCommit extends StagedCommit {
	/** signed commit */
	commit: Commit;
	/** signed commit CID */
	cid: CidLink;
	/** encoded commit bytes */
	commitBytes: Uint8Array<ArrayBuffer>;
}

/** options for {@link buildRecordProofCar} */
export interface BuildRecordProofCarOptions extends MstOptions {
	/** block source holding MST and record blocks */
	blocks: SyncBlockSource;
	/** encoded signed commit bytes */
	commitBytes: Uint8Array;
	/** target record collection */
	collection: string;
	/** target record key */
	rkey: string;
}

/** options for {@link buildRecordProofCarAsync} */
export interface BuildRecordProofCarAsyncOptions extends MstOptions {
	/** async block source holding MST and record blocks */
	blocks: AsyncBlockSource;
	/** encoded signed commit bytes */
	commitBytes: Uint8Array;
	/** target record collection */
	collection: string;
	/** target record key */
	rkey: string;
}

/**
 * stages repository writes against an MST without signing a commit
 *
 * @param options staging options
 * @returns staged blocks, proof blocks, ops, and removed CIDs
 * @throws {InvalidMstKeyError} if any `collection/rkey` is invalid
 * @throws {InvalidSwapError} if a `create` target already exists or a `swapRecord` check fails
 * @throws {RepoError} if `writes` has duplicate paths or an `update`/`delete` targets a missing record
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

	const ops: PreparedRepoOp[] = [];
	const mstOps: MstWriteOp[] = [];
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

		const currentCid = prevData !== null ? base.get(path) : null;
		const resolved = resolveWriteOp(op, path, currentCid, recordBlocks, removedLeavesMap);
		switch (resolved.kind) {
			case 'set': {
				mstOps.push({ type: 'set', key: path, value: resolved.cid });
				ops.push(resolved.op);
				break;
			}
			case 'delete': {
				mstOps.push({ type: 'delete', key: path });
				ops.push(resolved.op);
				break;
			}
			case 'noop': {
				break;
			}
		}
	}

	const next = base.apply(mstOps);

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
 * asynchronously stages repository writes against an MST without signing a commit
 *
 * @param options staging options
 * @returns staged blocks, proof blocks, ops, and removed CIDs
 * @throws {InvalidMstKeyError} if any `collection/rkey` is invalid
 * @throws {InvalidSwapError} if a `create` target already exists or a `swapRecord` check fails
 * @throws {RepoError} if `writes` has duplicate paths or an `update`/`delete` targets a missing record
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

	const ops: PreparedRepoOp[] = [];
	const mstOps: MstWriteOp[] = [];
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

		const currentCid = prevData !== null ? await base.get(path) : null;
		const resolved = resolveWriteOp(op, path, currentCid, recordBlocks, removedLeavesMap);
		switch (resolved.kind) {
			case 'set': {
				mstOps.push({ type: 'set', key: path, value: resolved.cid });
				ops.push(resolved.op);
				break;
			}
			case 'delete': {
				mstOps.push({ type: 'delete', key: path });
				ops.push(resolved.op);
				break;
			}
			case 'noop': {
				break;
			}
		}
	}

	const next = await base.apply(mstOps);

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
 * stages writes, signs and encodes a commit, and includes the commit block in `newBlocks` and
 * `relevantBlocks`
 *
 * @param options commit options
 * @returns signed commit and staged blocks
 * @throws {InvalidMstKeyError} if any `collection/rkey` is invalid
 * @throws {InvalidSwapError} if a `create` target already exists or a `swapRecord` check fails
 * @throws {RepoError} if `writes` has duplicate paths or an `update`/`delete` targets a missing record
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
 * builds a CAR v1 inclusion or exclusion proof for a record
 *
 * @param options proof options
 * @returns CAR v1 bytes
 * @throws {CommitVerificationError} if `commitBytes` is not a valid v3 commit
 * @throws {MissingBlockError} if a required block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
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
 * asynchronously builds a CAR v1 inclusion or exclusion proof for a record
 *
 * @param options proof options
 * @returns CAR v1 bytes
 * @throws {CommitVerificationError} if `commitBytes` is not a valid v3 commit
 * @throws {MissingBlockError} if a required block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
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
