import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';
import type { PublicKey } from '@atcute/crypto';
import type { AtprotoDid } from '@atcute/lexicons/syntax';

import {
	CommitVerificationError,
	InvalidMstNodeError,
	InvalidProofError,
	MissingBlockError,
} from './errors.ts';
import { MAX_MST_DEPTH, MAX_NODE_ENTRIES, decodeMstKey } from './mst/key.ts';
import { isNodeData } from './mst/types.ts';
import { assertDagCborCid } from './storage.ts';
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
	publicKey?: PublicKey;
	/** CAR archive bytes (full export or compact inclusion proof) */
	carBytes: Uint8Array;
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
		const { sig, ...unsigned } = commit;

		const data = CBOR.encode(unsigned);
		const valid = await publicKey.verify(CBOR.fromBytes(sig), data);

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
