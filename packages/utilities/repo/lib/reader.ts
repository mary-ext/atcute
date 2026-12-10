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
import { MAX_MST_DEPTH, parseMstKey } from './mst/key.ts';
import { deserializeMstNode } from './mst/node.ts';
import { assertDagCborCid } from './storage.ts';
import { type Commit, RepoEntry, type RepoReaderOptions, isCommit } from './types.ts';
import { CidMap } from './utils/cid-map.ts';
import { CidSet } from './utils/cid-set.ts';

/** @internal */
type EntryMap = CidMap<CarEntry>;

/** node entry object */
interface NodeEntry {
	key: string;
	cid: CidLink;
}

/** synchronous repository CAR reader */
export interface SyncRepoReader {
	/** root commit */
	readonly commit: Commit;
	/** root commit CID */
	readonly commitCid: CidLink;

	[Symbol.iterator](): IterableIterator<RepoEntry>;
}

/**
 * reads a repository CAR from a buffer
 *
 * @param buf CAR archive bytes
 * @param options reader options
 * @returns repository reader
 * @throws {RepoError} if the repository structure is invalid
 * @throws {CAR.CarBlockMismatchError} if a block does not match its CID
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
			const visited = new CidSet();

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
 * reads and validates a DAG-CBOR block from the entry map
 *
 * @param map CAR entries keyed by CID
 * @param link CID link to read
 * @param validate type guard for the decoded block
 * @param def expected block role
 * @returns decoded block data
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
 * walks MST entries in key order
 *
 * @param map CAR entries keyed by CID
 * @param pointer current MST node CID
 * @param depth current traversal depth
 * @param visited visited MST node CIDs
 * @returns generator yielding node entries
 * @internal
 */
export function* walkMstEntries(
	map: EntryMap,
	pointer: CidLink,
	depth: number = 0,
	visited: CidSet = new CidSet(),
): Generator<NodeEntry> {
	interface Frame {
		keys: readonly string[];
		values: readonly CidLink[];
		subtrees: readonly (CidLink | null)[];
		idx: number;
		depth: number;
	}

	const stack: Frame[] = [];

	const descend = (link: CidLink, curDepth: number): void => {
		let cur: CidLink | null = link;
		let d = curDepth;

		while (cur !== null) {
			if (d > MAX_MST_DEPTH) {
				throw new InvalidMstNodeError(`mst is too deep; depth=${d}`);
			}

			const cidBytes = assertDagCborCid(cur);
			if (!visited.add(cidBytes)) {
				throw new VisitedCidError(cur.$link);
			}

			const carEntry = map.get(cidBytes);
			if (carEntry === undefined) {
				throw new MissingBlockError(cur.$link, 'mst-node');
			}

			const node = deserializeMstNode(carEntry.bytes, false, cur);

			stack.push({ keys: node.keys, values: node.values, subtrees: node.subtrees, idx: 0, depth: d });
			cur = node.subtrees[0]!;
			d++;
		}
	};

	descend(pointer, depth);

	while (stack.length > 0) {
		const frame = stack[stack.length - 1]!;
		const i = frame.idx;
		if (i >= frame.keys.length) {
			stack.pop();
			continue;
		}

		frame.idx = i + 1;
		yield { key: frame.keys[i]!, cid: frame.values[i]! };

		const right = frame.subtrees[i + 1]!;
		if (right !== null) {
			descend(right, frame.depth + 1);
		}
	}
}
