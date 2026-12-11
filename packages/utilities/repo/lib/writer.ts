import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import * as CID from '@atcute/cid';
import { allocUnsafe } from '@atcute/uint8array';

import { type CommitSigner, decodeCommit, encodeCommit, signCommit } from './commit.ts';
import {
	InvalidMstNodeError,
	InvalidSwapError,
	MissingBlockError,
	RepoError,
	VisitedCidError,
} from './errors.ts';
import { AsyncMst } from './mst/async.ts';
import { decodeNodeBlock, isSameCidLink } from './mst/internal.ts';
import { MAX_MST_DEPTH, PATH_MAX, PATH_MIN, assertMstKey } from './mst/key.ts';
import { EMPTY_NODE_CID, MSTNode } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import type { MstOptions, MstWriteOp } from './mst/types.ts';
import { validateChildNode } from './mst/walker.ts';
import {
	type AsyncBlockSource,
	BlockMap,
	type SyncBlockSource,
	assertDagCborCid,
	verifyBlockBytes,
} from './storage.ts';
import type { Commit } from './types.ts';
import { CidMap } from './utils/cid-map.ts';
import { CidSet } from './utils/cid-set.ts';

/** write operation for {@link stageWrites}, {@link stageWritesAsync}, or {@link prepareCommit} */
export type RepoWriteOp =
	| {
			action: 'create';
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** record data */
			record: unknown;
	  }
	| {
			action: 'update';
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
			action: 'delete';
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
			/** omitted on creates per Sync v1.1 */
			prev?: undefined;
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

/** options for {@link buildRecordProofCarFromTree} */
export interface BuildRecordProofCarFromTreeOptions {
	/** MST handle rooted at the commit's `data` CID */
	tree: Mst;
	/** block source holding record blocks */
	blocks: SyncBlockSource;
	/** encoded signed commit bytes */
	commitBytes: Uint8Array;
	/** target record collection */
	collection: string;
	/** target record key */
	rkey: string;
	/**
	 * verify the record block against its CID; MST nodes follow the tree's own setting
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
}

/** options for {@link buildRecordProofCarFromTreeAsync} */
export interface BuildRecordProofCarFromTreeAsyncOptions {
	/** async MST handle rooted at the commit's `data` CID */
	tree: AsyncMst;
	/** async block source holding record blocks */
	blocks: AsyncBlockSource;
	/** encoded signed commit bytes */
	commitBytes: Uint8Array;
	/** target record collection */
	collection: string;
	/** target record key */
	rkey: string;
	/**
	 * verify the record block against its CID; MST nodes follow the tree's own setting
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
}

/** options for {@link exportRepoCar} */
export interface ExportRepoCarOptions {
	/** block source holding the commit, MST nodes, and record blocks */
	blocks: SyncBlockSource;
	/** root commit CID */
	commitCid: CidLink;
	/**
	 * verify each loaded block against its CID
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
	/**
	 * skip MST structural validation during traversal
	 *
	 * @default false
	 */
	trusted?: boolean;
}

/** options for {@link exportRepoCarAsync} */
export interface ExportRepoCarAsyncOptions {
	/** async block source holding the commit, MST nodes, and record blocks */
	blocks: AsyncBlockSource;
	/** root commit CID */
	commitCid: CidLink;
	/**
	 * verify each loaded block against its CID
	 *
	 * @default true
	 */
	verifyBlocks?: boolean;
	/**
	 * skip MST structural validation during traversal
	 *
	 * @default false
	 */
	trusted?: boolean;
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

	const paths = validateWritePaths(writes);
	const currentCids = prevData !== null ? paths.map((path) => base.get(path)) : null;
	const { ops, mstOps, recordBlocks, removedLeavesMap } = resolveWriteOps(writes, paths, currentCids);

	const { root, tree: next, newBlocks, removedNodes } = base.apply(mstOps);
	const relevantBlocks = new BlockMap();

	for (let i = 0, len = ops.length; i < len; i++) {
		next._collectCovering(ops[i]!.path, relevantBlocks);
	}

	return finalizeStagedCommit(
		root,
		prevData,
		ops,
		newBlocks,
		prevData === null ? [] : removedNodes,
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

	const paths = validateWritePaths(writes);
	const currentCids = prevData !== null ? await base._getMany(paths) : null;
	const { ops, mstOps, recordBlocks, removedLeavesMap } = resolveWriteOps(writes, paths, currentCids);

	const { root, tree: next, newBlocks, removedNodes } = await base.apply(mstOps);
	const relevantBlocks = new BlockMap();

	if (ops.length > 0) {
		await Promise.all(ops.map((op) => next._collectCovering(op.path, relevantBlocks)));
	}

	return finalizeStagedCommit(
		root,
		prevData,
		ops,
		newBlocks,
		prevData === null ? [] : removedNodes,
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
	let staged: StagedCommit;
	if (blocks instanceof BlockMap) {
		staged = stageWrites({
			blocks,
			prevData,
			writes,
			verifyBlocks,
			trusted,
			cacheSize,
		});
	} else {
		const asyncBlocks: AsyncBlockSource = {
			async get(cid) {
				return await blocks.get(cid);
			},
			getMany: 'getMany' in blocks && blocks.getMany !== undefined ? blocks.getMany.bind(blocks) : undefined,
		};

		staged = await stageWritesAsync({
			blocks: asyncBlocks,
			prevData,
			writes,
			verifyBlocks,
			trusted,
			cacheSize,
		});
	}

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
	const tree = Mst.open(blocks, commit.data, { verifyBlocks, trusted, cacheSize });

	return writeRecordProofCar(tree, blocks, commitBytes, `${collection}/${rkey}`, verifyBlocks ?? true);
};

/**
 * builds a CAR v1 inclusion or exclusion proof for a record from an already-open MST handle.
 *
 * reusing one handle across calls keeps decoded nodes in its cache, so serving many proofs against the same
 * commit avoids re-reading and re-hashing the upper MST nodes each time.
 *
 * @param options proof options
 * @returns CAR v1 bytes
 * @throws {CommitVerificationError} if `commitBytes` is not a valid v3 commit
 * @throws {RepoError} if `tree` is not rooted at the commit's `data` CID
 * @throws {MissingBlockError} if a required block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 */
export const buildRecordProofCarFromTree = ({
	tree,
	blocks,
	commitBytes,
	collection,
	rkey,
	verifyBlocks = true,
}: BuildRecordProofCarFromTreeOptions): Uint8Array<ArrayBuffer> => {
	assertTreeMatchesCommit(tree.root, decodeCommit(commitBytes));

	return writeRecordProofCar(tree, blocks, commitBytes, `${collection}/${rkey}`, verifyBlocks);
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
	const tree = AsyncMst.open(blocks, commit.data, { verifyBlocks, trusted, cacheSize });

	return writeRecordProofCarAsync(tree, blocks, commitBytes, `${collection}/${rkey}`, verifyBlocks ?? true);
};

/**
 * asynchronously builds a CAR v1 inclusion or exclusion proof for a record from an already-open MST handle.
 *
 * reusing one handle across calls keeps decoded nodes in its cache, so serving many proofs against the same
 * commit avoids re-reading and re-hashing the upper MST nodes each time.
 *
 * @param options proof options
 * @returns CAR v1 bytes
 * @throws {CommitVerificationError} if `commitBytes` is not a valid v3 commit
 * @throws {RepoError} if `tree` is not rooted at the commit's `data` CID
 * @throws {MissingBlockError} if a required block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 */
export const buildRecordProofCarFromTreeAsync = async ({
	tree,
	blocks,
	commitBytes,
	collection,
	rkey,
	verifyBlocks = true,
}: BuildRecordProofCarFromTreeAsyncOptions): Promise<Uint8Array<ArrayBuffer>> => {
	assertTreeMatchesCommit(tree.root, decodeCommit(commitBytes));

	return writeRecordProofCarAsync(tree, blocks, commitBytes, `${collection}/${rkey}`, verifyBlocks);
};

const assertTreeMatchesCommit = (root: CidLink, commit: Commit): void => {
	if (!isSameCidLink(root, commit.data)) {
		throw new RepoError(
			`tree root does not match commit data; root=${root.$link}; data=${commit.data.$link}`,
		);
	}
};

const writeRecordProofCar = (
	tree: Mst,
	blocks: SyncBlockSource,
	commitBytes: Uint8Array,
	key: string,
	verifyBlocks: boolean,
): Uint8Array<ArrayBuffer> => {
	const { value, blocks: proofBlocks } = tree.proof(key);
	const recordBytes = value !== null ? blocks.get(value) : null;

	return finishRecordProofCar(commitBytes, proofBlocks, value, recordBytes, verifyBlocks);
};

const writeRecordProofCarAsync = async (
	tree: AsyncMst,
	blocks: AsyncBlockSource,
	commitBytes: Uint8Array,
	key: string,
	verifyBlocks: boolean,
): Promise<Uint8Array<ArrayBuffer>> => {
	const { value, blocks: proofBlocks } = await tree.proof(key);
	const recordBytes = value !== null ? await blocks.get(value) : null;

	return finishRecordProofCar(commitBytes, proofBlocks, value, recordBytes, verifyBlocks);
};

const finishRecordProofCar = (
	commitBytes: Uint8Array,
	proofBlocks: BlockMap,
	value: CidLink | null,
	recordBytes: Uint8Array | null,
	verifyBlocks: boolean,
): Uint8Array<ArrayBuffer> => {
	const commitCid = CID.toCidLink(CID.createSync(CID.CODEC_DCBOR, commitBytes));
	proofBlocks.set(commitCid, commitBytes);

	if (value !== null) {
		if (recordBytes === null) {
			throw new MissingBlockError(value.$link, 'record');
		}
		if (verifyBlocks) {
			verifyBlockBytes(value, recordBytes);
		}
		proofBlocks.set(value, recordBytes);
	}

	return CAR.writeCar([commitCid], proofBlocks);
};

interface ExportFrame {
	node: MSTNode;
	lpath: string;
	rpath: string;
	depth: number;
	idx: number;
	parent: ExportFrame | null;
}

interface AsyncExportFrame extends ExportFrame {
	parent: AsyncExportFrame | null;
	subtreeBytes: (Uint8Array | null)[];
	recordBytes: (Uint8Array | null)[];
}

const parseExportCommit = (
	commitCid: CidLink,
	commitBytes: Uint8Array | null,
	verifyBlocks: boolean,
): { commit: Commit; raw: Uint8Array; bytes: Uint8Array } => {
	const raw = assertDagCborCid(commitCid);
	if (commitBytes === null) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}
	if (verifyBlocks) {
		verifyBlockBytes(commitCid, commitBytes);
	}

	return {
		commit: decodeCommit(commitBytes, commitCid),
		raw,
		bytes: commitBytes,
	};
};

const parseExportNode = (
	cid: CidLink,
	bytes: Uint8Array | null,
	depth: number,
	visited: CidSet,
	verifyBlocks: boolean,
	trusted: boolean,
): { raw: Uint8Array; node: MSTNode; bytes: Uint8Array } => {
	if (depth > MAX_MST_DEPTH) {
		throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
	}

	const raw = assertDagCborCid(cid);
	if (!visited.add(raw)) {
		throw new VisitedCidError(cid.$link);
	}

	if (bytes === null) {
		throw new MissingBlockError(cid.$link, 'mst-node');
	}

	const node = decodeNodeBlock(cid, bytes, { verifyBlocks, validateHeights: !trusted });
	return { raw, node, bytes };
};

const parseExportChildNode = (
	cid: CidLink,
	bytes: Uint8Array | null,
	parentHeight: number,
	lpath: string,
	rpath: string,
	depth: number,
	visited: CidSet,
	verifyBlocks: boolean,
	trusted: boolean,
): { raw: Uint8Array; node: MSTNode; bytes: Uint8Array } => {
	const loaded = parseExportNode(cid, bytes, depth, visited, verifyBlocks, trusted);
	if (!trusted) {
		validateChildNode(loaded.node, parentHeight, lpath, rpath);
	}
	return loaded;
};

const parseExportRecord = (
	cid: CidLink,
	bytes: Uint8Array | null,
	verifyBlocks: boolean,
): { raw: Uint8Array; bytes: Uint8Array } => {
	const raw = assertDagCborCid(cid);
	if (bytes === null) {
		throw new MissingBlockError(cid.$link, 'record');
	}
	if (verifyBlocks) {
		verifyBlockBytes(cid, bytes);
	}
	return { raw, bytes };
};

const prefetchExportNodeBlocks = async (
	blocks: AsyncBlockSource,
	node: MSTNode,
): Promise<{ subtreeBytes: (Uint8Array | null)[]; recordBytes: (Uint8Array | null)[] }> => {
	const subtrees = node.subtrees;
	const values = node.values;
	const subLen = subtrees.length;
	const valLen = values.length;

	const uniqueCids: CidLink[] = [];
	const dedup = new CidMap<number>();
	const subtreeSlots = new Int32Array(subLen).fill(-1);
	const recordSlots = new Int32Array(valLen).fill(-1);

	const enqueue = (cid: CidLink): number => {
		const raw = CID.toLinkBytes(cid);
		const existing = dedup.get(raw);
		if (existing !== undefined) {
			return existing;
		}
		const slot = uniqueCids.length;
		dedup.set(raw, slot);
		uniqueCids.push(cid);
		return slot;
	};

	for (let i = 0; i < subLen; i++) {
		const sub = subtrees[i]!;
		if (sub !== null) {
			subtreeSlots[i] = enqueue(sub);
		}
	}
	for (let i = 0; i < valLen; i++) {
		recordSlots[i] = enqueue(values[i]!);
	}

	const subtreeBytes: (Uint8Array | null)[] = Array.from({ length: subLen }, () => null);
	const recordBytes: (Uint8Array | null)[] = Array.from({ length: valLen }, () => null);

	if (uniqueCids.length === 0) {
		return { subtreeBytes, recordBytes };
	}

	let fetched: (Uint8Array | null)[];
	if (uniqueCids.length === 1) {
		fetched = [await blocks.get(uniqueCids[0]!)];
	} else if (blocks.getMany !== undefined) {
		fetched = await blocks.getMany(uniqueCids);
	} else {
		fetched = await Promise.all(uniqueCids.map((cid) => blocks.get(cid)));
	}

	for (let i = 0; i < subLen; i++) {
		const slot = subtreeSlots[i]!;
		if (slot !== -1) {
			subtreeBytes[i] = fetched[slot] ?? null;
		}
	}
	for (let i = 0; i < valLen; i++) {
		recordBytes[i] = fetched[recordSlots[i]!] ?? null;
	}

	return { subtreeBytes, recordBytes };
};

/**
 * streams a repository as CAR v1 chunks in preorder: commit block first, then MST nodes in preorder with each
 * record block emitted immediately after its entry (repeating shared record blocks in place)
 *
 * @param options export options
 * @yields CAR v1 byte chunks (header followed by block entries)
 * @throws {CommitVerificationError} if the root block is not a valid signed v3 commit
 * @throws {MissingBlockError} if the commit, an MST node, or a record block is missing
 * @throws {BlockMismatchError} if `verifyBlocks` is true and a block does not match its CID
 * @throws {VisitedCidError} if an MST node CID is visited more than once
 * @throws {InvalidMstNodeError} if an MST node is malformed or exceeds depth limits
 */
export function* exportRepoCar({
	blocks,
	commitCid,
	verifyBlocks = true,
	trusted = false,
}: ExportRepoCarOptions): Generator<Uint8Array<ArrayBuffer>> {
	const parsedCommit = parseExportCommit(commitCid, blocks.get(commitCid), verifyBlocks);

	yield encodeCarHeader([commitCid]);
	yield encodeCarEntry(parsedCommit.raw, parsedCommit.bytes);

	const visited = new CidSet();
	const rootCid = parsedCommit.commit.data;
	const rootLoaded = parseExportNode(rootCid, blocks.get(rootCid), 0, visited, verifyBlocks, trusted);
	yield encodeCarEntry(rootLoaded.raw, rootLoaded.bytes);

	if (rootLoaded.node.isEmpty) {
		return;
	}

	const rootHeight = rootLoaded.node.requireHeight();
	let top: ExportFrame | null = {
		node: rootLoaded.node,
		lpath: PATH_MIN,
		rpath: PATH_MAX,
		depth: 0,
		idx: -1,
		parent: null,
	};

	const descend = (
		frame: ExportFrame,
		cid: CidLink,
		lpath: string,
		rpath: string,
	): { entry: Uint8Array<ArrayBuffer>; childFrame: ExportFrame } => {
		const child = parseExportChildNode(
			cid,
			blocks.get(cid),
			rootHeight - frame.depth,
			lpath,
			rpath,
			frame.depth + 1,
			visited,
			verifyBlocks,
			trusted,
		);
		return {
			entry: encodeCarEntry(child.raw, child.bytes),
			childFrame: {
				node: child.node,
				lpath,
				rpath,
				depth: frame.depth + 1,
				idx: -1,
				parent: frame,
			},
		};
	};

	while (top !== null) {
		const frame: ExportFrame = top;
		const { keys, values, subtrees } = frame.node;
		const len = keys.length;

		if (frame.idx === -1) {
			frame.idx = 0;
			const left = subtrees[0]!;
			if (left !== null) {
				const { entry, childFrame } = descend(frame, left, frame.lpath, len === 0 ? frame.rpath : keys[0]!);
				yield entry;
				top = childFrame;
				continue;
			}
		}

		const i = frame.idx;
		if (i >= len) {
			top = frame.parent;
			continue;
		}

		frame.idx = i + 1;

		const recCid = values[i]!;
		const rec = parseExportRecord(recCid, blocks.get(recCid), verifyBlocks);
		yield encodeCarEntry(rec.raw, rec.bytes);

		const right = subtrees[i + 1]!;
		if (right !== null) {
			const { entry, childFrame } = descend(
				frame,
				right,
				keys[i]!,
				i + 1 === len ? frame.rpath : keys[i + 1]!,
			);
			yield entry;
			top = childFrame;
		}
	}
}

/**
 * asynchronously streams a repository as CAR v1 chunks in preorder: commit block first, then MST nodes in
 * preorder with each record block emitted immediately after its entry (repeating shared record blocks in
 * place)
 *
 * @param options export options
 * @yields CAR v1 byte chunks (header followed by block entries)
 * @throws {CommitVerificationError} if the root block is not a valid signed v3 commit
 * @throws {MissingBlockError} if the commit, an MST node, or a record block is missing
 * @throws {BlockMismatchError} if `verifyBlocks` is true and a block does not match its CID
 * @throws {VisitedCidError} if an MST node CID is visited more than once
 * @throws {InvalidMstNodeError} if an MST node is malformed or exceeds depth limits
 */
export async function* exportRepoCarAsync({
	blocks,
	commitCid,
	verifyBlocks = true,
	trusted = false,
}: ExportRepoCarAsyncOptions): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	const parsedCommit = parseExportCommit(commitCid, await blocks.get(commitCid), verifyBlocks);

	yield encodeCarHeader([commitCid]);
	yield encodeCarEntry(parsedCommit.raw, parsedCommit.bytes);

	const visited = new CidSet();
	const rootCid = parsedCommit.commit.data;
	const rootLoaded = parseExportNode(rootCid, await blocks.get(rootCid), 0, visited, verifyBlocks, trusted);
	yield encodeCarEntry(rootLoaded.raw, rootLoaded.bytes);

	if (rootLoaded.node.isEmpty) {
		return;
	}

	const rootHeight = rootLoaded.node.requireHeight();
	const rootPrefetched = await prefetchExportNodeBlocks(blocks, rootLoaded.node);
	let top: AsyncExportFrame | null = {
		node: rootLoaded.node,
		lpath: PATH_MIN,
		rpath: PATH_MAX,
		depth: 0,
		idx: -1,
		parent: null,
		subtreeBytes: rootPrefetched.subtreeBytes,
		recordBytes: rootPrefetched.recordBytes,
	};

	const descend = async (
		frame: AsyncExportFrame,
		subIdx: number,
		cid: CidLink,
		lpath: string,
		rpath: string,
	): Promise<{ entry: Uint8Array<ArrayBuffer>; childFrame: AsyncExportFrame }> => {
		const bytes = frame.subtreeBytes[subIdx]!;
		frame.subtreeBytes[subIdx] = null;

		const child = parseExportChildNode(
			cid,
			bytes,
			rootHeight - frame.depth,
			lpath,
			rpath,
			frame.depth + 1,
			visited,
			verifyBlocks,
			trusted,
		);
		const prefetched = await prefetchExportNodeBlocks(blocks, child.node);
		return {
			entry: encodeCarEntry(child.raw, child.bytes),
			childFrame: {
				node: child.node,
				lpath,
				rpath,
				depth: frame.depth + 1,
				idx: -1,
				parent: frame,
				subtreeBytes: prefetched.subtreeBytes,
				recordBytes: prefetched.recordBytes,
			},
		};
	};

	while (top !== null) {
		const frame: AsyncExportFrame = top;
		const { keys, values, subtrees } = frame.node;
		const len = keys.length;

		if (frame.idx === -1) {
			frame.idx = 0;
			const left = subtrees[0]!;
			if (left !== null) {
				const { entry, childFrame } = await descend(
					frame,
					0,
					left,
					frame.lpath,
					len === 0 ? frame.rpath : keys[0]!,
				);
				yield entry;
				top = childFrame;
				continue;
			}
		}

		const i = frame.idx;
		if (i >= len) {
			top = frame.parent;
			continue;
		}

		frame.idx = i + 1;

		const recBytes = frame.recordBytes[i]!;
		frame.recordBytes[i] = null;
		const rec = parseExportRecord(values[i]!, recBytes, verifyBlocks);
		yield encodeCarEntry(rec.raw, rec.bytes);

		const right = subtrees[i + 1]!;
		if (right !== null) {
			const { entry, childFrame } = await descend(
				frame,
				i + 1,
				right,
				keys[i]!,
				i + 1 === len ? frame.rpath : keys[i + 1]!,
			);
			yield entry;
			top = childFrame;
		}
	}
}

// #region internal helpers

const varintSize = (n: number): number => {
	let len = 1;
	let v = n;
	while (v >= 0x80) {
		v = Math.floor(v / 128);
		len++;
	}
	return len;
};

const writeVarint = (n: number, out: Uint8Array, offset: number): number => {
	let v = n;
	let pos = offset;
	while (v >= 0x80) {
		out[pos++] = (v & 0x7f) | 0x80;
		v = Math.floor(v / 128);
	}
	out[pos++] = v;
	return pos;
};

const encodeCarHeader = (roots: readonly CidLink[]): Uint8Array<ArrayBuffer> => {
	const headerData = CBOR.encode({ version: 1, roots });
	const prefixLen = varintSize(headerData.length);
	const out = allocUnsafe(prefixLen + headerData.length);
	writeVarint(headerData.length, out, 0);
	out.set(headerData, prefixLen);
	return out;
};

const encodeCarEntry = (cid: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> => {
	const entrySize = cid.length + data.length;
	const prefixLen = varintSize(entrySize);
	const out = allocUnsafe(prefixLen + entrySize);
	writeVarint(entrySize, out, 0);
	out.set(cid, prefixLen);
	out.set(data, prefixLen + cid.length);
	return out;
};

const validateWritePaths = (writes: readonly RepoWriteOp[]): string[] => {
	const paths: string[] = [];
	const seenPaths = new Set<string>();

	for (let i = 0, len = writes.length; i < len; i++) {
		const op = writes[i]!;
		const path = `${op.collection}/${op.rkey}`;
		assertMstKey(path);

		if (seenPaths.has(path)) {
			throw new RepoError(`duplicate write path in commit; path=${path}`);
		}
		seenPaths.add(path);
		paths.push(path);
	}

	return paths;
};

const resolveWriteOps = (
	writes: readonly RepoWriteOp[],
	paths: readonly string[],
	currentCids: readonly (CidLink | null)[] | null,
): {
	ops: PreparedRepoOp[];
	mstOps: MstWriteOp[];
	recordBlocks: BlockMap;
	removedLeavesMap: CidMap<CidLink>;
} => {
	const ops: PreparedRepoOp[] = [];
	const mstOps: MstWriteOp[] = [];
	const recordBlocks = new BlockMap();
	const removedLeavesMap = new CidMap<CidLink>();

	for (let i = 0, len = writes.length; i < len; i++) {
		const path = paths[i]!;
		const currentCid = currentCids !== null ? currentCids[i]! : null;
		const resolved = resolveWriteOp(writes[i]!, path, currentCid, recordBlocks, removedLeavesMap);
		switch (resolved.kind) {
			case 'set': {
				mstOps.push({ action: 'set', key: path, value: resolved.cid });
				ops.push(resolved.op);
				break;
			}
			case 'delete': {
				mstOps.push({ action: 'delete', key: path });
				ops.push(resolved.op);
				break;
			}
			case 'noop': {
				break;
			}
		}
	}

	return { ops, mstOps, recordBlocks, removedLeavesMap };
};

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
	switch (op.action) {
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
				op: { action: 'create', path, cid: recordCid },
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
