import type { CarEntry } from '@atcute/car';
import * as CAR from '@atcute/car';
import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';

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

/** @internal */
type EntryMap = CidMap<CarEntry>;

/** node entry object */
interface NodeEntry {
	key: string;
	cid: CidLink;
}

/** synchronous repository CAR reader exposing the root commit and an iterable of records */
export interface SyncRepoReader {
	/** root commit object of the repository */
	readonly commit: Commit;
	/** CID link of the root commit */
	readonly commitCid: CidLink;

	[Symbol.iterator](): IterableIterator<RepoEntry>;
}

/**
 * reads the commit and records of a repository CAR from a buffer
 *
 * @param buf the CAR archive bytes
 * @param options reader options
 * @returns a {@link SyncRepoReader} exposing `commit`, `commitCid`, and record iteration
 * @throws {RepoError} if the archive or repository structure is malformed, a block is missing, or the MST
 *   contains cycles or shared subtrees ({@link VisitedCidError})
 * @throws {CAR.CarBlockMismatchError} if a block's bytes do not match its CID
 */
export const fromUint8Array = (buf: Uint8Array, options?: RepoReaderOptions): SyncRepoReader => {
	const car = CAR.fromUint8Array(buf, options);
	const roots = car.roots;

	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	const map: EntryMap = new CidMap();
	let count = 0;
	for (const entry of car) {
		map.set(entry.cid.bytes, entry);
		count++;
	}

	// [commit, mst node, record?]
	if (count < 2) {
		throw new RepoError(`expected at least 2 blocks in the archive; got=${count}`);
	}

	const commitCid = roots[0]!;
	const commit = readEntry(map, commitCid, isCommit, 'commit');

	return {
		commit,
		commitCid,

		*[Symbol.iterator](): IterableIterator<RepoEntry> {
			const visited = new CidMap<boolean>();

			for (const { key, cid } of walkMstEntries(map, commit.data, 0, visited)) {
				const { collection, rkey } = parseMstKey(key);

				const cidBytes = assertDagCborCid(cid);
				const carEntry = map.get(cidBytes);
				if (carEntry === undefined) {
					throw new MissingBlockError(cid.$link, 'record');
				}

				yield new RepoEntry(collection, rkey, cid, carEntry);
			}
		},
	};
};

/**
 * reads a DAG-CBOR block from the blockmap and validates it against the provided validation function
 *
 * @param map CAR entries keyed by CID
 * @param link a CID link to read
 * @param validate a validation function to validate the decoded data
 * @param def expected block role for error reporting
 * @returns the decoded and validated data
 * @internal
 */
export const readEntry = <T>(
	map: EntryMap,
	link: CidLink,
	validate: (value: unknown) => value is T,
	def: 'commit' | 'mst-node',
): T => {
	const cidBytes = assertDagCborCid(link);

	// defer CID string encoding until an error occurs
	const entry = map.get(cidBytes);
	if (entry === undefined) {
		throw new MissingBlockError(link.$link, def);
	}

	const data = CBOR.decode(entry.bytes);
	if (!validate(data)) {
		if (def === 'commit') {
			throw new CommitVerificationError(`expected commit block; cid=${link.$link}`);
		}
		throw new InvalidMstNodeError(`expected mst node block`, link.$link);
	}

	return data;
};

/**
 * walks the entries of a Merkle Search Tree (MST) in depth-first key order, rejecting excessive depth and
 * repeated node CIDs (cycles or shared subtrees)
 *
 * @param map CAR entries keyed by CID
 * @param pointer a CID link to the current MST node
 * @param depth current traversal depth, used to bound recursion
 * @param visited per-traversal set of visited MST node CIDs
 * @returns a generator that yields the entries of the MST
 * @internal
 */
export function* walkMstEntries(
	map: EntryMap,
	pointer: CidLink,
	depth: number = 0,
	visited: CidMap<boolean> = new CidMap(),
): Generator<NodeEntry> {
	if (depth > MAX_MST_DEPTH) {
		throw new InvalidMstNodeError(`mst is too deep; depth=${depth}`);
	}

	const cidBytes = assertDagCborCid(pointer);
	if (visited.has(cidBytes)) {
		throw new VisitedCidError(pointer.$link);
	}
	visited.set(cidBytes, true);

	const data = readEntry(map, pointer, isNodeData, 'mst-node');
	const entries = data.e;

	if (entries.length > MAX_NODE_ENTRIES) {
		throw new InvalidMstNodeError(`mst node has too many entries; count=${entries.length}`, pointer.$link);
	}

	let lastKey = '';

	if (data.l !== null) {
		yield* walkMstEntries(map, data.l, depth + 1, visited);
	}

	for (let i = 0, il = entries.length; i < il; i++) {
		const entry = entries[i]!;

		const key = decodeMstKey(lastKey, entry);
		lastKey = key;

		yield { key: key, cid: entry.v };

		if (entry.t !== null) {
			yield* walkMstEntries(map, entry.t, depth + 1, visited);
		}
	}
}
