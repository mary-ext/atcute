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
import { hasChildSubtree } from './mst/internal.ts';
import { MAX_MST_DEPTH } from './mst/key.ts';
import { deserializeMstNode } from './mst/node.ts';
import { assertDagCborCid } from './storage.ts';
import { type Commit, RepoEntry, type RepoReaderOptions, isCommit } from './types.ts';
import { CAR_INDEX_MAX_BYTES, CarBlockIndex, toPlainUint8Array } from './utils/car-index.ts';
import { CidMap } from './utils/cid-map.ts';
import { CidSet } from './utils/cid-set.ts';

/** @internal */
type EntryMap = CidMap<CarEntry>;

/** node entry object */
interface NodeEntry {
	key: string;
	cid: CidLink;
}

interface WalkFrame {
	keys: readonly string[];
	values: readonly CidLink[];
	subtrees: readonly (CidLink | null)[];
	idx: number;
	depth: number;
	parent: WalkFrame | null;
}

interface BlockLookup {
	getBytes(cidBytes: Uint8Array): Uint8Array | null;
	getCarEntry(cidBytes: Uint8Array): CarEntry | undefined;
}

/** synchronous repository CAR reader */
export interface SyncRepoReader {
	/** root commit */
	readonly commit: Commit;
	/** root commit CID */
	readonly commitCid: CidLink;

	[Symbol.iterator](): IterableIterator<RepoEntry>;
}

const createRecordEntry = (lookup: BlockLookup, key: string, cid: CidLink): RepoEntry => {
	const slash = key.indexOf('/');
	const cidBytes = assertDagCborCid(cid);
	const carEntry = lookup.getCarEntry(cidBytes);
	if (carEntry === undefined) {
		throw new MissingBlockError(cid.$link, 'record');
	}

	return new RepoEntry(key.slice(0, slash), key.slice(slash + 1), cid, carEntry);
};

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
	const plain = toPlainUint8Array(buf);
	const car = CAR.fromUint8Array(plain, options);
	const roots = car.roots;

	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	let lookup: BlockLookup;
	let count = 0;

	if (plain.byteLength <= CAR_INDEX_MAX_BYTES) {
		const index = new CarBlockIndex(plain);
		for (const entry of car) {
			index.add(entry.entryStart, entry.cidStart, entry.bytesEnd);
			count++;
		}
		lookup = index;
	} else {
		const map: EntryMap = new CidMap();
		for (const entry of car) {
			map.set(entry.cid.bytes, entry);
			count++;
		}
		lookup = {
			getBytes: (cidBytes) => map.get(cidBytes)?.bytes ?? null,
			getCarEntry: (cidBytes) => map.get(cidBytes),
		};
	}

	// [commit, mst node, record?]
	if (count < 2) {
		throw new RepoError(`expected at least 2 blocks in the archive; got=${count}`);
	}

	const commitCid = roots[0]!;
	const commitBytes = lookup.getBytes(assertDagCborCid(commitCid));
	if (commitBytes === null) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	const commit = CBOR.decode(commitBytes);
	if (!isCommit(commit)) {
		throw new CommitVerificationError(`expected commit block; cid=${commitCid.$link}`);
	}

	return {
		commit,
		commitCid,

		*[Symbol.iterator](): IterableIterator<RepoEntry> {
			const visited = new CidSet();
			let top: WalkFrame | null = null;

			const loadNode = (link: CidLink, d: number) => {
				if (d > MAX_MST_DEPTH) {
					throw new InvalidMstNodeError(`mst is too deep; depth=${d}`);
				}

				const cidBytes = assertDagCborCid(link);
				if (!visited.add(cidBytes)) {
					throw new VisitedCidError(link.$link);
				}

				const bytes = lookup.getBytes(cidBytes);
				if (bytes === null) {
					throw new MissingBlockError(link.$link, 'mst-node');
				}

				return deserializeMstNode(bytes, false, link);
			};

			const descend = (link: CidLink, curDepth: number): void => {
				let cur: CidLink | null = link;
				let d = curDepth;

				while (cur !== null) {
					const node = loadNode(cur, d);
					top = {
						keys: node.keys,
						values: node.values,
						subtrees: node.subtrees,
						idx: 0,
						depth: d,
						parent: top,
					};
					cur = node.subtrees[0]!;
					d++;
				}
			};

			descend(commit.data, 0);

			frameLoop: while (top !== null) {
				const frame: WalkFrame = top;
				const keys = frame.keys;
				const values = frame.values;
				const subtrees = frame.subtrees;
				const len = keys.length;

				for (let i = frame.idx; i < len;) {
					yield createRecordEntry(lookup, keys[i]!, values[i]!);

					const right = subtrees[i + 1]!;
					i++;
					if (right === null) {
						continue;
					}

					const child = loadNode(right, frame.depth + 1);
					if (!hasChildSubtree(child)) {
						const cKeys = child.keys;
						const cVals = child.values;
						for (let j = 0, cLen = cKeys.length; j < cLen; j++) {
							yield createRecordEntry(lookup, cKeys[j]!, cVals[j]!);
						}
						continue;
					}

					const parentFrame = i >= len ? frame.parent : frame;
					if (i < len) {
						frame.idx = i;
					}

					top = {
						keys: child.keys,
						values: child.values,
						subtrees: child.subtrees,
						idx: 0,
						depth: frame.depth + 1,
						parent: parentFrame,
					};
					const childLeft = child.subtrees[0]!;
					if (childLeft !== null) {
						descend(childLeft, frame.depth + 2);
					}
					continue frameLoop;
				}

				top = frame.parent;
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
	let top: WalkFrame | null = null;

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

			top = {
				keys: node.keys,
				values: node.values,
				subtrees: node.subtrees,
				idx: 0,
				depth: d,
				parent: top,
			};
			cur = node.subtrees[0]!;
			d++;
		}
	};

	descend(pointer, depth);

	while (top !== null) {
		const frame: WalkFrame = top;
		const i = frame.idx;
		if (i >= frame.keys.length) {
			top = frame.parent;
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
