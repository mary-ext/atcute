import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import type { AtprotoDid } from '@atcute/lexicons/syntax';

import { type CommitVerifier, decodeCommit, verifyCommitSignature } from './commit.ts';
import {
	CommitVerificationError,
	InvalidMstNodeError,
	InvalidProofError,
	MissingBlockError,
} from './errors.ts';
import { isSameCidLink } from './mst/internal.ts';
import { MAX_MST_DEPTH, MAX_NODE_ENTRIES, assertMstKey, decodeMstKey, parseMstKey } from './mst/key.ts';
import { EMPTY_NODE_CID } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import { type MstWriteOp, isNodeData } from './mst/types.ts';
import { BlockMap, type SyncBlockSource, assertDagCborCid, verifyBlockBytes } from './storage.ts';
import { type Commit, isCommit } from './types.ts';
import { CidMap } from './utils/cid-map.ts';

type EntryMap = CidMap<CarEntry>;

/** result returned by {@link verifyRecord} */
export interface VerifiedRecord {
	/** CID of the record */
	cid: string;
	/** decoded record data */
	record: unknown;
	/** verified commit block containing this record */
	commit: Commit;
}

/** options for {@link verifyRecord} */
export interface VerifyRecordOptions {
	/** expected repository DID; rejected if the commit's DID differs */
	did?: AtprotoDid;
	/** collection of the target record */
	collection: string;
	/** record key of the target record */
	rkey: string;
	/** signing key to verify the commit signature against; skipped if omitted */
	publicKey?: CommitVerifier;
	/** CAR archive bytes (full export or compact inclusion proof) */
	carBytes: Uint8Array;
}

/** operation declared in a Sync v1.1 `#commit` firehose event */
export interface CommitOp {
	/** operation type */
	action: 'create' | 'update' | 'delete';
	/** full MST key (`collection/rkey`) */
	path: string;
	/** new record CID (required for `create` and `update`, null for `delete`) */
	cid: CidLink | null;
	/** previous record CID (null/omitted for `create`, required for `update` and `delete`) */
	prev?: CidLink | null;
}

/** options for {@link verifyInductiveCommit} */
export interface VerifyInductiveCommitOptions {
	/** CAR bytes from the `#commit` firehose event (`event.blocks`) */
	blocks: Uint8Array;
	/** operations declared by the `#commit` event (`event.ops`) */
	ops: readonly CommitOp[];
	/** previous MST root CID (`event.prevData`), or `null` for a genesis commit */
	prevData: CidLink | null;
	/** expected repository DID (`event.repo`); rejected if the commit's DID differs */
	did?: string;
	/** expected revision (`event.rev`); rejected if the commit's rev differs */
	rev?: string;
	/** signing key to verify the commit signature against; skipped if omitted */
	publicKey?: CommitVerifier;
}

/** verified operation produced by {@link verifyInductiveCommit} */
export type VerifiedRecordOp =
	| {
			action: 'create';
			/** full MST key (`collection/rkey`) */
			path: string;
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** created record CID */
			cid: CidLink;
			/** always null for creates */
			prev: null;
			/** raw DAG-CBOR record bytes */
			bytes: Uint8Array;
			/** decoded record value */
			record: unknown;
	  }
	| {
			action: 'update';
			/** full MST key (`collection/rkey`) */
			path: string;
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** updated record CID */
			cid: CidLink;
			/** previous record CID */
			prev: CidLink;
			/** raw DAG-CBOR record bytes */
			bytes: Uint8Array;
			/** decoded record value */
			record: unknown;
	  }
	| {
			action: 'delete';
			/** full MST key (`collection/rkey`) */
			path: string;
			/** record collection */
			collection: string;
			/** record key */
			rkey: string;
			/** always null for deletes */
			cid: null;
			/** deleted record CID */
			prev: CidLink;
			/** always null for deletes */
			bytes: null;
			/** always undefined for deletes */
			record: undefined;
	  };

/** result returned by {@link verifyInductiveCommit} */
export interface VerifiedInductiveCommit {
	/** verified commit object */
	commit: Commit;
	/** CID link of the verified commit */
	cid: CidLink;
	/** verified operations with decoded records */
	ops: VerifiedRecordOp[];
}

/**
 * verifies that a record is committed at `collection/rkey` in a repository CAR, and returns it.
 *
 * the CAR may be a full repository export or a compact inclusion proof (as returned by
 * `com.atproto.sync.getRecord`). authenticity rests on three things: every block read is checked against its
 * CID, the commit is signed (when a public key is given), and the walk descends only by CIDs reachable from
 * the signed commit. it does not validate the overall tree shape (depth layering, sibling ordering) — that is
 * a separate, whole-repo concern and is not required to prove a single record's inclusion.
 *
 * @param options verification options and CAR bytes
 * @returns the target record's CID, decoded data, and verified commit
 * @throws {CommitVerificationError} if the commit is invalid, the DID differs, or signature verification
 *   fails
 * @throws {InvalidProofError} if the CAR has no root/blocks or the record cannot be found
 * @throws {MissingBlockError} if the root commit block is missing from the CAR
 * @throws {InvalidMstNodeError} if an MST node on the descended path is malformed or exceeds depth/entry
 *   limits
 * @throws {CAR.CarBlockMismatchError} if a block on the record's path does not match its CID
 */
export const verifyRecord = async ({
	did,
	collection,
	rkey,
	publicKey,
	carBytes,
}: VerifyRecordOptions): Promise<VerifiedRecord> => {
	// index blocks without hashing them; the descent verifies each block it actually reads, so an unrelated
	// bad block never costs work and partial proofs (with unlinked blocks omitted) are fine
	const reader = CAR.fromUint8Array(carBytes, { verifyBlocks: false });
	if (reader.header.data.roots.length < 1) {
		throw new InvalidProofError(`car must have at least one root`);
	}

	const blockmap: EntryMap = new CidMap();
	let count = 0;
	for (const entry of reader) {
		blockmap.set(entry.cid.bytes, entry);
		count++;
	}

	if (count < 1) {
		throw new InvalidProofError(`car must have at least one block`);
	}

	const root = reader.header.data.roots[0]!;
	const commitEntry = loadVerified(blockmap, root);
	if (commitEntry === undefined) {
		throw new MissingBlockError(root.$link, 'commit');
	}

	const commit = CBOR.decode(commitEntry.bytes);
	if (!isCommit(commit)) {
		throw new CommitVerificationError(`expected commit block; cid=${root.$link}`);
	}

	if (did !== undefined && commit.did !== did) {
		throw new CommitVerificationError(`did in commit does not match expected did`);
	}

	if (publicKey) {
		const valid = await verifyCommitSignature(commit, publicKey);
		if (!valid) {
			throw new CommitVerificationError(`signature verification failed`);
		}
	}

	const targetKey = `${collection}/${rkey}`;
	const found = descend(blockmap, commit.data, targetKey);
	if (found === null) {
		throw new InvalidProofError(`could not find record in car`);
	}

	return {
		cid: found.cid,
		record: found.record,
		commit,
	};
};

/**
 * verifies that `key` is included in the MST rooted at `root`, validating every descended node's CID,
 * DAG-CBOR codec, height, prefix compaction, and cross-node key bounds
 *
 * @param source synchronous block source containing the MST proof blocks
 * @param root CID link of the root MST node
 * @param key full MST key (`collection/rkey`)
 * @returns the record value CID committed at `key`
 * @throws {InvalidProofError} if `key` is absent from the MST
 * @throws {MissingBlockError} if a required MST node block is missing
 * @throws {BlockMismatchError} if a block does not hash to its CID
 * @throws {InvalidMstNodeError} if a descended MST node violates structural invariants
 */
export const verifyInclusion = (source: SyncBlockSource, root: CidLink, key: string): CidLink => {
	const tree = Mst.open(source, root);
	const value = tree.get(key);
	if (value === null) {
		throw new InvalidProofError(`key not present in mst; key=${key}`);
	}

	return value;
};

/**
 * verifies that `key` is excluded (absent) from the MST rooted at `root`, validating every descended node's
 * CID, DAG-CBOR codec, height, prefix compaction, and cross-node key bounds
 *
 * @param source synchronous block source containing the MST proof blocks
 * @param root CID link of the root MST node
 * @param key full MST key (`collection/rkey`)
 * @throws {InvalidProofError} if `key` is present in the MST
 * @throws {MissingBlockError} if a required MST node block is missing along the descended path
 * @throws {BlockMismatchError} if a block does not hash to its CID
 * @throws {InvalidMstNodeError} if a descended MST node violates structural invariants
 */
export const verifyExclusion = (source: SyncBlockSource, root: CidLink, key: string): void => {
	const tree = Mst.open(source, root);
	const value = tree.get(key);
	if (value !== null) {
		throw new InvalidProofError(`key is present in mst; key=${key}`);
	}
};

/**
 * verifies a Sync v1.1 inductive `#commit` firehose event entirely in memory.
 *
 * checks commit structure, optional DID/rev/signature, every accessed block's DAG-CBOR CID and hash,
 * duplicate-path absence, exact pre-inversion MST state for every op, and that inverting all `ops` on the
 * committed MST reconstructs `prevData` (or the canonical empty MST root for genesis commits).
 *
 * @param options firehose commit CAR bytes, ops, prevData, and optional DID/rev/publicKey checks
 * @returns verified commit, commit CID, and verified operations with decoded records
 * @throws {CommitVerificationError} if the commit is invalid, DID/rev differs, or signature fails
 * @throws {InvalidProofError} if ops are malformed/duplicated, pre-inversion checks fail, or inverted root
 *   does not match `prevData`
 * @throws {MissingBlockError} if a required commit, MST node, or record block is missing
 * @throws {BlockMismatchError} if any accessed block's bytes do not hash to its CID
 * @throws {InvalidMstNodeError} if any accessed MST node violates structural invariants
 */
export const verifyInductiveCommit = async ({
	blocks,
	ops,
	prevData,
	did,
	rev,
	publicKey,
}: VerifyInductiveCommitOptions): Promise<VerifiedInductiveCommit> => {
	const { roots, blocks: blockMap } = BlockMap.fromCar(blocks, { verifyBlocks: false });
	if (roots.length < 1) {
		throw new InvalidProofError(`car must have at least one root`);
	}

	const commitCid = roots[0]!;
	assertDagCborCid(commitCid);

	const commitBytes = blockMap.get(commitCid);
	if (commitBytes === null) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	verifyBlockBytes(commitCid, commitBytes);
	const commit = decodeCommit(commitBytes);

	if (did !== undefined && commit.did !== did) {
		throw new CommitVerificationError(`did in commit does not match expected did`);
	}

	if (rev !== undefined && commit.rev !== rev) {
		throw new CommitVerificationError(`rev in commit does not match expected rev`);
	}

	if (publicKey !== undefined) {
		const valid = await verifyCommitSignature(commit, publicKey);
		if (!valid) {
			throw new CommitVerificationError(`signature verification failed`);
		}
	}

	const expectedPrevData = prevData ?? EMPTY_NODE_CID;
	assertDagCborCid(expectedPrevData);
	assertDagCborCid(commit.data);

	if (ops.length === 0) {
		if (!isSameCidLink(commit.data, expectedPrevData)) {
			throw new InvalidProofError(
				`empty commit data does not match prevData; expected=${expectedPrevData.$link}; actual=${commit.data.$link}`,
			);
		}

		return {
			commit,
			cid: commitCid,
			ops: [],
		};
	}

	const mst = Mst.open(blockMap, commit.data);
	const seenPaths = new Set<string>();
	const verifiedOps: VerifiedRecordOp[] = [];
	const inverseOps: MstWriteOp[] = [];

	for (let i = 0, len = ops.length; i < len; i++) {
		const op = ops[i]!;
		const path = op.path;
		assertMstKey(path);

		if (seenPaths.has(path)) {
			throw new InvalidProofError(`duplicate op path in commit; path=${path}`);
		}
		seenPaths.add(path);

		const { collection, rkey } = parseMstKey(path);
		const currentVal = mst.get(path);

		switch (op.action) {
			case 'create': {
				if (op.cid === null || (op.prev !== undefined && op.prev !== null)) {
					throw new InvalidProofError(`invalid create op; path=${path}`);
				}

				assertDagCborCid(op.cid);
				if (currentVal === null || !isSameCidLink(currentVal, op.cid)) {
					throw new InvalidProofError(`created key missing or mismatched in mst; path=${path}`);
				}

				const recordBytes = blockMap.get(op.cid);
				if (recordBytes === null) {
					throw new MissingBlockError(op.cid.$link, 'record');
				}

				verifyBlockBytes(op.cid, recordBytes);
				const record = CBOR.decode(recordBytes);

				inverseOps.push({ type: 'delete', key: path });
				verifiedOps.push({
					action: 'create',
					path,
					collection,
					rkey,
					cid: op.cid,
					prev: null,
					bytes: recordBytes,
					record,
				});
				break;
			}
			case 'update': {
				if (prevData === null) {
					throw new InvalidProofError(`genesis commit cannot contain update op; path=${path}`);
				}

				if (op.cid === null || op.prev === undefined || op.prev === null) {
					throw new InvalidProofError(`invalid update op; path=${path}`);
				}

				assertDagCborCid(op.cid);
				assertDagCborCid(op.prev);

				if (isSameCidLink(op.cid, op.prev)) {
					throw new InvalidProofError(`update op cid matches prev; path=${path}`);
				}

				if (currentVal === null || !isSameCidLink(currentVal, op.cid)) {
					throw new InvalidProofError(`updated key missing or mismatched in mst; path=${path}`);
				}

				const recordBytes = blockMap.get(op.cid);
				if (recordBytes === null) {
					throw new MissingBlockError(op.cid.$link, 'record');
				}

				verifyBlockBytes(op.cid, recordBytes);
				const record = CBOR.decode(recordBytes);

				inverseOps.push({ type: 'set', key: path, value: op.prev });
				verifiedOps.push({
					action: 'update',
					path,
					collection,
					rkey,
					cid: op.cid,
					prev: op.prev,
					bytes: recordBytes,
					record,
				});
				break;
			}
			case 'delete': {
				if (prevData === null) {
					throw new InvalidProofError(`genesis commit cannot contain delete op; path=${path}`);
				}

				if (op.cid !== null || op.prev === undefined || op.prev === null) {
					throw new InvalidProofError(`invalid delete op; path=${path}`);
				}

				assertDagCborCid(op.prev);

				if (currentVal !== null) {
					throw new InvalidProofError(`deleted key still present in mst; path=${path}`);
				}

				inverseOps.push({ type: 'set', key: path, value: op.prev });
				verifiedOps.push({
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
				throw new InvalidProofError(`unknown op action; action=${String(op.action)}`);
			}
		}
	}

	const inverted = mst.apply(inverseOps);
	if (!isSameCidLink(inverted.root, expectedPrevData)) {
		throw new InvalidProofError(
			`inductive proof root mismatch; expected=${expectedPrevData.$link}; actual=${inverted.root.$link}`,
		);
	}

	return {
		commit,
		cid: commitCid,
		ops: verifiedOps,
	};
};

const loadVerified = (blockmap: EntryMap, link: CidLink): CarEntry | undefined => {
	const cidBytes = assertDagCborCid(link);
	const entry = blockmap.get(cidBytes);
	if (entry !== undefined) {
		CAR.verifyBlock(entry.cid, entry.bytes);
	}

	return entry;
};

const descend = (
	blockmap: EntryMap,
	pointer: CidLink,
	targetKey: string,
	depth: number = 0,
): { cid: string; record: unknown } | null => {
	if (depth > MAX_MST_DEPTH) {
		throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
	}

	const block = loadVerified(blockmap, pointer);
	if (block === undefined) {
		// a node on the path is absent (e.g. a proof that does not cover this key)
		return null;
	}

	const node = CBOR.decode(block.bytes);
	if (!isNodeData(node)) {
		throw new InvalidMstNodeError(`invalid mst node`, pointer.$link);
	}

	const entries = node.e;
	if (entries.length > MAX_NODE_ENTRIES) {
		throw new InvalidMstNodeError(`mst node has too many entries; count=${entries.length}`, pointer.$link);
	}

	// scan entries in key order; `subtree` tracks the sub-tree holding keys just before the current entry. the
	// target either matches an entry exactly, or falls into the one sub-tree whose range covers it
	let lastKey = '';
	let subtree: CidLink | null = node.l;

	for (let i = 0, il = entries.length; i < il; i++) {
		const entry = entries[i]!;
		const key = decodeMstKey(lastKey, entry);
		lastKey = key;

		if (key === targetKey) {
			return loadRecord(blockmap, entry.v);
		}

		if (key > targetKey) {
			break;
		}

		subtree = entry.t;
	}

	return subtree !== null ? descend(blockmap, subtree, targetKey, depth + 1) : null;
};

const loadRecord = (blockmap: EntryMap, pointer: CidLink): { cid: string; record: unknown } | null => {
	const block = loadVerified(blockmap, pointer);
	if (block === undefined) {
		return null;
	}

	return { cid: pointer.$link, record: CBOR.decode(block.bytes) };
};
