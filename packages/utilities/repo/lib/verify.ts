import type { CarEntry } from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';

import { type CommitVerifier, decodeCommit, verifyCommitSignature } from './commit.ts';
import {
	CommitVerificationError,
	InvalidMstNodeError,
	InvalidProofError,
	MissingBlockError,
	VisitedCidError,
} from './errors.ts';
import { decodeNodeBlock, isSameCidLink } from './mst/internal.ts';
import { MAX_MST_DEPTH, PATH_MAX, PATH_MIN, assertMstKey, parseMstKey } from './mst/key.ts';
import { EMPTY_NODE_CID, type MSTNode, deserializeMstNode } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import type { MstWriteOp } from './mst/types.ts';
import { validateChildNode } from './mst/walker.ts';
import type { SyncRepoReader } from './reader.ts';
import { BlockMap, assertDagCborCid, verifyBlockBytes } from './storage.ts';
import { type Commit, RepoEntry } from './types.ts';
import { type CarBlockLookup, openCarLookup } from './utils/car-index.ts';
import { CidSet } from './utils/cid-set.ts';

/** options for {@link verifyRepo} */
export interface VerifyRepoOptions {
	/** CAR archive bytes */
	carBytes: Uint8Array;
	/** expected repository DID */
	did?: string;
	/** signing key to verify the commit signature, or null to skip signature verification */
	publicKey: CommitVerifier | null;
}

/** result returned by {@link verifyRecord} */
export interface VerifiedRecord {
	/** record CID */
	cid: CidLink;
	/** raw record DAG-CBOR bytes */
	bytes: Uint8Array;
	/** decoded record */
	record: unknown;
	/** verified commit */
	commit: Commit;
	/** verified commit CID */
	commitCid: CidLink;
}

/** result returned by {@link verifyRecordProof} */
export type VerifiedRecordProof =
	| {
			status: 'present';
			/** record CID */
			cid: CidLink;
			/** raw record DAG-CBOR bytes */
			bytes: Uint8Array;
			/** decoded record */
			record: unknown;
			/** verified commit */
			commit: Commit;
			/** verified commit CID */
			commitCid: CidLink;
	  }
	| {
			status: 'absent';
			/** verified commit */
			commit: Commit;
			/** verified commit CID */
			commitCid: CidLink;
	  };

/** options for {@link verifyRecordProof} and {@link verifyRecord} */
export interface VerifyRecordOptions {
	/** expected repository DID */
	did?: string;
	/** target record collection */
	collection: string;
	/** target record key */
	rkey: string;
	/** signing key to verify the commit signature, or null to skip signature verification */
	publicKey: CommitVerifier | null;
	/** CAR archive bytes */
	carBytes: Uint8Array;
}

/** operation from a Sync v1.1 `#commit` event */
export interface CommitOp {
	/** operation type */
	action: 'create' | 'update' | 'delete' | (string & {});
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
	/** signing key to verify the commit signature, or null to skip signature verification */
	publicKey: CommitVerifier | null;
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
			/** omitted on creates per Sync v1.1 */
			prev?: undefined;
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
 * verifies a full repository CAR archive: commit structure, optional DID and signature, complete MST
 * structure (heights, bounds, depth, uniqueness), and presence and integrity of every reachable record
 * block.
 *
 * returns a {@link SyncRepoReader} whose `blocks` contains only the verified blocks reachable from the commit
 * (excluding any unreferenced blocks in the CAR).
 *
 * @param options verification options
 * @returns verified repository reader
 * @throws {InvalidProofError} if the CAR has no roots
 * @throws {CommitVerificationError} if the commit is invalid, DID mismatches, or signature verification fails
 * @throws {MissingBlockError} if the commit, an MST node, or a referenced record block is missing
 * @throws {BlockMismatchError} if any reachable block does not match its CID
 * @throws {VisitedCidError} if an MST node CID is visited more than once
 * @throws {InvalidMstNodeError} if any MST node is malformed or violates height, bound, or depth invariants
 */
export const verifyRepo = async ({
	carBytes,
	did,
	publicKey,
}: VerifyRepoOptions): Promise<SyncRepoReader> => {
	// defer block hashing so only blocks reachable from the commit are hashed and returned
	const { roots, lookup } = openCarLookup(carBytes, { verifyBlocks: false });
	if (roots.length < 1) {
		throw new InvalidProofError(`car must have at least one root`);
	}

	const commitCid = roots[0]!;
	const commitEntry = loadVerified(lookup, commitCid);
	if (commitEntry === undefined) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	const commit = decodeCommit(commitEntry.bytes, commitCid);

	if (did !== undefined && commit.did !== did) {
		throw new CommitVerificationError(`did in commit does not match expected did`);
	}

	if (publicKey !== null) {
		await verifyCommitSignature(commit, publicKey);
	}

	const reachableBlocks = new BlockMap();
	reachableBlocks.set(commitCid, commitEntry.bytes);

	const visitedNodes = new CidSet();
	const verifiedRecords = new CidSet();

	const loadVerifiedNode = (cid: CidLink, depth: number): MSTNode => {
		if (depth > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
		}

		const rawCid = assertDagCborCid(cid);
		if (!visitedNodes.add(rawCid)) {
			throw new VisitedCidError(cid.$link);
		}

		const bytes = lookup.getBytes(rawCid);
		if (bytes === null) {
			throw new MissingBlockError(cid.$link, 'mst-node');
		}

		const node = decodeNodeBlock(cid, bytes, { verifyBlocks: true, validateHeights: true });
		reachableBlocks.set(cid, bytes);
		return node;
	};

	const verifyNodeLeaves = (node: MSTNode): void => {
		const values = node.values;
		for (let i = 0, len = values.length; i < len; i++) {
			const valCid = values[i]!;
			const rawCid = assertDagCborCid(valCid);
			if (!verifiedRecords.add(rawCid)) {
				continue;
			}

			const bytes = lookup.getBytes(rawCid);
			if (bytes === null) {
				throw new MissingBlockError(valCid.$link, 'record');
			}

			verifyBlockBytes(valCid, bytes);
			reachableBlocks.set(valCid, bytes);
		}
	};

	const rootNode = loadVerifiedNode(commit.data, 0);
	if (!rootNode.isEmpty) {
		verifyNodeLeaves(rootNode);

		interface VerifyFrame {
			node: MSTNode;
			lpath: string;
			rpath: string;
			depth: number;
			idx: number;
			parent: VerifyFrame | null;
		}

		const rootHeight = rootNode.requireHeight();
		let top: VerifyFrame | null = {
			node: rootNode,
			lpath: PATH_MIN,
			rpath: PATH_MAX,
			depth: 0,
			idx: 0,
			parent: null,
		};

		while (top !== null) {
			const frame: VerifyFrame = top;
			const { keys, subtrees } = frame.node;
			const len = keys.length;

			let i = frame.idx;
			while (i <= len && subtrees[i] === null) {
				i++;
			}

			if (i > len) {
				top = frame.parent;
				continue;
			}

			frame.idx = i + 1;

			const childLpath = i === 0 ? frame.lpath : keys[i - 1]!;
			const childRpath = i === len ? frame.rpath : keys[i]!;
			const child = loadVerifiedNode(subtrees[i]!, frame.depth + 1);
			validateChildNode(child, rootHeight - frame.depth, childLpath, childRpath);
			verifyNodeLeaves(child);

			top = {
				node: child,
				lpath: childLpath,
				rpath: childRpath,
				depth: frame.depth + 1,
				idx: 0,
				parent: frame,
			};
		}
	}

	let tree: Mst | undefined;
	const getTree = (): Mst => {
		return (tree ??= Mst.open(reachableBlocks, commit.data, { verifyBlocks: false, trusted: true }));
	};

	return {
		commit,
		commitCid,
		blocks: reachableBlocks,

		get tree(): Mst {
			return getTree();
		},

		*[Symbol.iterator](): IterableIterator<RepoEntry> {
			for (const [key, cid] of getTree().entries()) {
				const slash = key.indexOf('/');
				const carEntry = lookup.getCarEntry(assertDagCborCid(cid))!;
				yield new RepoEntry(key.slice(0, slash), key.slice(slash + 1), cid, carEntry);
			}
		},
	};
};

/**
 * verifies a record inclusion or exclusion proof in a repository CAR.
 *
 * returns `{ status: 'present', ... }` when the record is proven present under the commit's MST root, or `{
 * status: 'absent', ... }` when descending the signed path reaches a null subtree. missing path nodes or
 * record blocks throw {@link MissingBlockError} rather than reporting absence.
 *
 * only blocks along the target record's path are hashed and decoded: partial proof CARs intentionally omit
 * sibling subtrees, and MST structure outside the descended path does not affect the inclusion or absence of
 * the target key.
 *
 * @param options verification options
 * @returns discriminated proof result (`present` or `absent`) with verified commit metadata
 * @throws {InvalidMstKeyError} if `collection/rkey` is not a valid MST key
 * @throws {CommitVerificationError} if the commit is invalid, DID mismatches, or signature verification fails
 * @throws {InvalidProofError} if the CAR has no roots or blocks
 * @throws {MissingBlockError} if the commit block, a path MST node, or the record block is missing
 * @throws {InvalidMstNodeError} if a descended MST node is malformed or violates key bounds
 * @throws {BlockMismatchError} if a descended block does not match its CID
 */
export const verifyRecordProof = async ({
	did,
	collection,
	rkey,
	publicKey,
	carBytes,
}: VerifyRecordOptions): Promise<VerifiedRecordProof> => {
	const targetKey = `${collection}/${rkey}`;
	assertMstKey(targetKey);

	// index blocks without hashing them; the descent verifies each block it actually reads, so an unrelated
	// bad block never costs work and partial proofs (with unlinked blocks omitted) are fine
	const { roots, lookup, blockCount } = openCarLookup(carBytes, { verifyBlocks: false });
	if (roots.length < 1) {
		throw new InvalidProofError(`car must have at least one root`);
	}

	if (blockCount < 1) {
		throw new InvalidProofError(`car must have at least one block`);
	}

	const commitCid = roots[0]!;
	const commitEntry = loadVerified(lookup, commitCid);
	if (commitEntry === undefined) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	const commit = decodeCommit(commitEntry.bytes, commitCid);

	if (did !== undefined && commit.did !== did) {
		throw new CommitVerificationError(`did in commit does not match expected did`);
	}

	if (publicKey !== null) {
		await verifyCommitSignature(commit, publicKey);
	}

	const found = descend(lookup, commit.data, targetKey);
	if (found === null) {
		return {
			status: 'absent',
			commit,
			commitCid,
		};
	}

	return {
		status: 'present',
		cid: found.cid,
		bytes: found.bytes,
		record: found.record,
		commit,
		commitCid,
	};
};

/**
 * verifies a record inclusion proof in a repository CAR and returns the record.
 *
 * thin wrapper over {@link verifyRecordProof} that throws {@link InvalidProofError} when the record is proven
 * absent.
 *
 * @param options verification options
 * @returns record CID, raw bytes, decoded record, and verified commit metadata
 * @throws {InvalidMstKeyError} if `collection/rkey` is not a valid MST key
 * @throws {CommitVerificationError} if the commit is invalid, DID mismatches, or signature verification fails
 * @throws {InvalidProofError} if the proof is empty or the record is proven absent
 * @throws {MissingBlockError} if the commit block, a path MST node, or the record block is missing
 * @throws {InvalidMstNodeError} if a descended MST node is malformed or violates key bounds
 * @throws {BlockMismatchError} if a descended block does not match its CID
 */
export const verifyRecord = async (options: VerifyRecordOptions): Promise<VerifiedRecord> => {
	const result = await verifyRecordProof(options);
	if (result.status === 'absent') {
		throw new InvalidProofError(`could not find record in car`);
	}

	return {
		cid: result.cid,
		bytes: result.bytes,
		record: result.record,
		commit: result.commit,
		commitCid: result.commitCid,
	};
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

	if (publicKey !== null) {
		await verifyCommitSignature(commit, publicKey);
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

				inverseOps.push({ action: 'delete', key: path });
				verifiedOps.push({
					action: 'create',
					path,
					collection,
					rkey,
					cid: op.cid,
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

				inverseOps.push({ action: 'set', key: path, value: op.prev });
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

				inverseOps.push({ action: 'set', key: path, value: op.prev });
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

const loadVerified = (lookup: CarBlockLookup, link: CidLink): CarEntry | undefined => {
	const cidBytes = assertDagCborCid(link);
	const entry = lookup.getCarEntry(cidBytes);
	if (entry !== undefined) {
		verifyBlockBytes(link, entry.bytes);
	}

	return entry;
};

const descend = (
	lookup: CarBlockLookup,
	pointer: CidLink,
	targetKey: string,
): { cid: CidLink; bytes: Uint8Array; record: unknown } | null => {
	let cur: CidLink | null = pointer;
	let lpath = PATH_MIN;
	let rpath = PATH_MAX;
	let d = 0;

	while (cur !== null) {
		if (d > MAX_MST_DEPTH) {
			throw new InvalidMstNodeError(`mst is too deep; depth=${d}`);
		}

		const block = loadVerified(lookup, cur);
		if (block === undefined) {
			throw new MissingBlockError(cur.$link, 'mst-node');
		}

		const node = deserializeMstNode(block.bytes, false, cur);
		if (d > 0 && node.isEmpty) {
			throw new InvalidMstNodeError(`non-root mst node cannot be empty`, cur.$link);
		}

		const keys = node.keys;
		const len = keys.length;
		if (len > 0) {
			if (keys[0]! <= lpath) {
				throw new InvalidMstNodeError(
					`mst child key violates lower bound; key=${keys[0]}; lpath=${lpath}`,
					cur.$link,
				);
			}
			const lastKey = keys[len - 1]!;
			if (lastKey >= rpath) {
				throw new InvalidMstNodeError(
					`mst child key violates upper bound; key=${lastKey}; rpath=${rpath}`,
					cur.$link,
				);
			}
		}

		const idx = node.lowerBound(targetKey);
		if (idx < len && keys[idx] === targetKey) {
			return loadRecord(lookup, node.values[idx]!);
		}

		if (idx > 0) {
			lpath = keys[idx - 1]!;
		}
		if (idx < len) {
			rpath = keys[idx]!;
		}

		cur = node.subtrees[idx]!;
		d++;
	}

	return null;
};

const loadRecord = (
	lookup: CarBlockLookup,
	pointer: CidLink,
): { cid: CidLink; bytes: Uint8Array; record: unknown } => {
	const block = loadVerified(lookup, pointer);
	if (block === undefined) {
		throw new MissingBlockError(pointer.$link, 'record');
	}

	return { cid: pointer, bytes: block.bytes, record: CBOR.decode(block.bytes) };
};
