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
	/** record CID */
	cid: string;
	/** decoded record */
	record: unknown;
	/** verified commit */
	commit: Commit;
}

/** options for {@link verifyRecord} */
export interface VerifyRecordOptions {
	/** expected repository DID */
	did?: AtprotoDid;
	/** target record collection */
	collection: string;
	/** target record key */
	rkey: string;
	/** signing key to verify the commit signature */
	publicKey?: CommitVerifier;
	/** CAR archive bytes */
	carBytes: Uint8Array;
}

/** operation from a Sync v1.1 `#commit` event */
export interface CommitOp {
	/** operation type */
	action: 'create' | 'update' | 'delete';
	/** MST key (`collection/rkey`) */
	path: string;
	/** new record CID, or null for deletes */
	cid: CidLink | null;
	/** previous record CID */
	prev?: CidLink | null;
}

/** options for {@link verifyInductiveCommit} */
export interface VerifyInductiveCommitOptions {
	/** CAR bytes from the `#commit` event */
	blocks: Uint8Array;
	/** operations from the `#commit` event */
	ops: readonly CommitOp[];
	/** previous MST root CID, or null for a genesis commit */
	prevData: CidLink | null;
	/** expected repository DID */
	did?: string;
	/** expected commit revision */
	rev?: string;
	/** signing key to verify the commit signature */
	publicKey?: CommitVerifier;
}

/** verified operation returned by {@link verifyInductiveCommit} */
export type VerifiedRecordOp =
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
			/** previous record CID */
			prev: null;
			/** raw record bytes */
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
			/** previous record CID */
			prev: CidLink;
			/** raw record bytes */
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
			/** deleted record CID */
			prev: CidLink;
			/** raw record bytes */
			bytes: null;
			/** decoded record */
			record: undefined;
	  };

/** result returned by {@link verifyInductiveCommit} */
export interface VerifiedInductiveCommit {
	/** verified commit */
	commit: Commit;
	/** verified commit CID */
	cid: CidLink;
	/** verified operations */
	ops: VerifiedRecordOp[];
}

/**
 * verifies a record inclusion proof in a repository CAR and returns the record. does not validate MST shape
 * outside the record's path.
 *
 * @param options verification options
 * @returns record CID, decoded record, and verified commit
 * @throws {CommitVerificationError} if the commit is invalid, DID mismatches, or signature verification fails
 * @throws {InvalidProofError} if the proof is empty or the record is not found
 * @throws {MissingBlockError} if the root commit block is missing
 * @throws {InvalidMstNodeError} if a descended MST node is invalid
 * @throws {CAR.CarBlockMismatchError} if a block does not match its CID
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
 * verifies that `key` is present in the MST and returns its value CID
 *
 * @param source block source containing the proof blocks
 * @param root root MST node CID
 * @param key MST key (`collection/rkey`)
 * @returns record value CID
 * @throws {InvalidProofError} if `key` is absent
 * @throws {MissingBlockError} if a required node block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 * @throws {InvalidMstNodeError} if a descended node is invalid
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
 * verifies that `key` is absent from the MST
 *
 * @param source block source containing the proof blocks
 * @param root root MST node CID
 * @param key MST key (`collection/rkey`)
 * @throws {InvalidProofError} if `key` is present
 * @throws {MissingBlockError} if a required node block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 * @throws {InvalidMstNodeError} if a descended node is invalid
 */
export const verifyExclusion = (source: SyncBlockSource, root: CidLink, key: string): void => {
	const tree = Mst.open(source, root);
	const value = tree.get(key);
	if (value !== null) {
		throw new InvalidProofError(`key is present in mst; key=${key}`);
	}
};

/**
 * verifies a Sync v1.1 inductive `#commit` event
 *
 * @param options verification options
 * @returns verified commit, commit CID, and operations
 * @throws {CommitVerificationError} if the commit is invalid, DID/rev mismatches, or signature verification
 *   fails
 * @throws {InvalidProofError} if the ops or inductive proof are invalid
 * @throws {MissingBlockError} if a required block is missing
 * @throws {BlockMismatchError} if a block does not match its CID
 * @throws {InvalidMstNodeError} if an accessed MST node is invalid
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
