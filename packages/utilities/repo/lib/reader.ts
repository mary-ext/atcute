import * as CBOR from '@atcute/cbor';
import type { CidLink } from '@atcute/cid';

import {
	CommitVerificationError,
	InvalidMstNodeError,
	MissingBlockError,
	RepoError,
	VisitedCidError,
} from './errors.ts';
import { MAX_MST_DEPTH } from './mst/key.ts';
import { deserializeMstNode } from './mst/node.ts';
import { Mst } from './mst/sync.ts';
import { BlockMap, assertDagCborCid } from './storage.ts';
import { type Commit, RepoEntry, type RepoReaderOptions, isDecodedCommit } from './types.ts';
import { type CarBlockLookup, openCarLookup } from './utils/car-index.ts';
import { CidSet } from './utils/cid-set.ts';

interface WalkFrame {
	keys: readonly string[];
	values: readonly CidLink[];
	subtrees: readonly (CidLink | null)[];
	idx: number;
	depth: number;
	parent: WalkFrame | null;
}

/** synchronous repository CAR reader */
export interface SyncRepoReader {
	/** root commit */
	readonly commit: Commit;
	/** root commit CID */
	readonly commitCid: CidLink;
	/** indexed block map over all blocks in the CAR archive */
	readonly blocks: BlockMap;
	/** read-only MST handle rooted at `commit.data` */
	readonly tree: Mst;

	[Symbol.iterator](): IterableIterator<RepoEntry>;
}

const createRecordEntry = (lookup: CarBlockLookup, key: string, cid: CidLink): RepoEntry => {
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
	const { roots, lookup, blockCount } = openCarLookup(buf, options);

	if (roots.length < 1) {
		throw new RepoError(`expected at least 1 root in the car archive; got=${roots.length}`);
	}

	// [commit, mst node, record?]
	if (blockCount < 2) {
		throw new RepoError(`expected at least 2 blocks in the archive; got=${blockCount}`);
	}

	const commitCid = roots[0]!;
	const commitBytes = lookup.getBytes(assertDagCborCid(commitCid));
	if (commitBytes === null) {
		throw new MissingBlockError(commitCid.$link, 'commit');
	}

	const commit = CBOR.decode(commitBytes);
	if (!isDecodedCommit(commit)) {
		throw new CommitVerificationError(`expected commit block; cid=${commitCid.$link}`);
	}

	let blocks: BlockMap | undefined;
	let tree: Mst | undefined;

	return {
		commit,
		commitCid,

		get blocks(): BlockMap {
			return (blocks ??= BlockMap._fromCarLookup(lookup));
		},

		get tree(): Mst {
			// blocks were already verified (or intentionally skipped) during `openCarLookup`
			return (tree ??= Mst.open(this.blocks, commit.data, { verifyBlocks: false }));
		},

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

			while (top !== null) {
				const frame: WalkFrame = top;
				const i = frame.idx;
				if (i >= frame.keys.length) {
					top = frame.parent;
					continue;
				}

				frame.idx = i + 1;
				yield createRecordEntry(lookup, frame.keys[i]!, frame.values[i]!);

				const right = frame.subtrees[i + 1]!;
				if (right !== null) {
					descend(right, frame.depth + 1);
				}
			}
		},
	};
};
