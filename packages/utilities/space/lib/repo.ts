import * as CBOR from '@atcute/cbor';
import * as CID from '@atcute/cid';
import {
	type Did,
	type Nsid,
	type RecordKey,
	type SpaceRef,
	type Tid,
	isDid,
	isSpaceRef,
	isTid,
} from '@atcute/lexicons/syntax';
import * as STAR from '@atcute/star';
import { compare, concat, decodeUtf8From, encodeUtf8, equals } from '@atcute/uint8array';

import { SpaceRepoVerificationError } from './errors.ts';
import { type SpaceArchiveSource, toReadableStream } from './internal/stream.ts';
import { LtHash, formatRecordPath, parseRecordPath } from './lthash.ts';

export type { SpaceArchiveSource };

/** current space repository commit version */
export const SPACE_COMMIT_VERSION = 1;

/** STAR `$type` for space repository archives */
export const SPACE_REPO_STAR_TYPE = 'atproto-space-repo';

const MAX_KEY_SIZE = 4 * 1024;

/** maximum DAG-CBOR encoded record size in bytes (1 MiB) */
export const MAX_RECORD_SIZE = 1024 * 1024;

/** STAR reader limits for space repository archives */
export const SPACE_REPO_STAR_LIMITS: STAR.StarReaderOptions = {
	maxMetaLength: 64 * 1024,
	maxKeyLength: MAX_KEY_SIZE,
	maxValueLength: MAX_RECORD_SIZE,
};

/** space repository commit metadata */
export interface SpaceRepoCommit {
	readonly ver: 1;
	readonly space: SpaceRef;
	readonly repo: Did;
	readonly rev: Tid;
	readonly data: Uint8Array;
}

/** a verified record yielded from a space repository STAR archive */
export interface VerifiedSpaceRepoEntry<T = Record<string, unknown>> {
	readonly collection: Nsid;
	readonly rkey: RecordKey;
	readonly cid: CID.Cid;
	readonly rawValue: Uint8Array;
	readonly value: T;
}

/** record input for writing a space repository archive */
export interface SpaceRepoRecordInput {
	readonly collection: Nsid;
	readonly rkey: RecordKey;
	readonly value: Record<string, unknown>;
}

/** pre-encoded record input for streaming a space repository archive */
export interface SerializedSpaceRecord {
	readonly collection: Nsid;
	readonly rkey: RecordKey;
	readonly bytes: Uint8Array;
}

/** expected commit constraints checked while reading a space repository archive */
export interface ExpectedSpaceRepoCommit {
	readonly space?: SpaceRef;
	readonly repo?: Did;
	readonly rev?: Tid;
	readonly data?: Uint8Array;
}

/** streaming verified reader for an `atproto-space-repo` STAR archive */
export interface SpaceRepoReader {
	readonly commit: SpaceRepoCommit;
	readonly records: AsyncIterable<VerifiedSpaceRepoEntry>;
	/**
	 * returns the verified `LtHash` after `records` has been completely drained.
	 *
	 * @returns verified `LtHash` matching `commit.data`
	 * @throws {SpaceRepoVerificationError} if called before `records` has finished verifying
	 */
	lthash(): LtHash;
	dispose(): Promise<void>;
	[Symbol.asyncDispose](): Promise<void>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

/**
 * validates and extracts a `SpaceRepoCommit` from decoded STAR metadata.
 *
 * @param meta decoded STAR metadata object
 * @returns parsed commit
 * @throws {SpaceRepoVerificationError} if `meta` is not valid space repository metadata
 */
export const parseSpaceRepoCommit = (meta: unknown): SpaceRepoCommit => {
	if (!isPlainObject(meta)) {
		throw new SpaceRepoVerificationError(`invalid repo metadata: expected object`);
	}

	if (meta.$type !== SPACE_REPO_STAR_TYPE) {
		throw new SpaceRepoVerificationError(`invalid repo metadata: unexpected $type`);
	}

	if (meta.ver !== SPACE_COMMIT_VERSION) {
		throw new SpaceRepoVerificationError(`unsupported commit version: ${String(meta.ver)}`);
	}

	if (typeof meta.space !== 'string' || !isSpaceRef(meta.space)) {
		throw new SpaceRepoVerificationError(`invalid repo metadata: invalid space`);
	}

	if (typeof meta.repo !== 'string' || !isDid(meta.repo)) {
		throw new SpaceRepoVerificationError(`invalid repo metadata: invalid repo`);
	}

	if (typeof meta.rev !== 'string' || !isTid(meta.rev)) {
		throw new SpaceRepoVerificationError(`invalid repo metadata: invalid rev`);
	}

	if (!CBOR.isBytes(meta.data)) {
		throw new SpaceRepoVerificationError(`invalid repo metadata: invalid data`);
	}

	return {
		ver: SPACE_COMMIT_VERSION,
		space: meta.space,
		repo: meta.repo,
		rev: meta.rev,
		data: CBOR.fromBytes(meta.data),
	};
};

const assertExpectedCommit = (commit: SpaceRepoCommit, expected?: ExpectedSpaceRepoCommit): void => {
	if (!expected) {
		return;
	}
	if (expected.space !== undefined && commit.space !== expected.space) {
		throw new SpaceRepoVerificationError(`commit is for another space: ${commit.space}`);
	}
	if (expected.repo !== undefined && commit.repo !== expected.repo) {
		throw new SpaceRepoVerificationError(`commit is for another repo: ${commit.repo}`);
	}
	if (expected.rev !== undefined && commit.rev !== expected.rev) {
		throw new SpaceRepoVerificationError(`commit rev mismatch: ${commit.rev}`);
	}
	if (expected.data !== undefined && !equals(commit.data, expected.data)) {
		throw new SpaceRepoVerificationError(`commit data mismatch`);
	}
};

const decodeVerifiedEntry = (
	key: Uint8Array,
	value: Uint8Array,
	prevKey: Uint8Array | undefined,
): VerifiedSpaceRepoEntry => {
	let path: string;
	try {
		path = decodeUtf8From(key);
	} catch (cause) {
		throw new SpaceRepoVerificationError(`invalid UTF-8 record path`, { cause });
	}

	const { collection, rkey } = parseRecordPath(path);

	if (prevKey !== undefined && compare(key, prevKey) <= 0) {
		throw new SpaceRepoVerificationError(`records out of order at ${path}`);
	}

	let decoded: unknown;
	try {
		decoded = CBOR.decode(value);
	} catch (cause) {
		throw new SpaceRepoVerificationError(`invalid record cbor at ${path}`, { cause });
	}

	if (!isPlainObject(decoded)) {
		throw new SpaceRepoVerificationError(`invalid record at ${path}`);
	}

	const cid = CID.createSync(CID.CODEC_DCBOR, value);

	return {
		collection,
		rkey,
		cid,
		rawValue: value,
		value: decoded,
	};
};

/**
 * reads and verifies a space repository STAR archive from bytes or a byte stream.
 *
 * each record is folded into a running `LtHash` as `records` is iterated with `for await`, and the final
 * digest is checked against `commit.data` at the end of the archive. once `records` has finished iterating,
 * call `reader.lthash()` to retrieve the verified `LtHash` without re-hashing. callers must drain `records`
 * completely before trusting yielded entries, and dispose the reader if stopping early.
 *
 * @param source STAR archive bytes or byte stream
 * @param expected optional expected commit fields to enforce before streaming records
 * @returns streaming reader exposing the parsed commit, verified record iterable, and final `LtHash`
 * @throws {SpaceRepoVerificationError} if the header, commit metadata, entry ordering/encoding, or final
 *   `LtHash` is invalid
 */
export const readSpaceRepo = async (
	source: SpaceArchiveSource,
	expected?: ExpectedSpaceRepoCommit,
): Promise<SpaceRepoReader> => {
	const starReader = STAR.fromStream(toReadableStream(source), SPACE_REPO_STAR_LIMITS);

	try {
		let meta: STAR.StarMeta;
		try {
			meta = await starReader.meta();
		} catch (cause) {
			throw new SpaceRepoVerificationError(
				`invalid repo archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			);
		}

		const commit = parseSpaceRepoCommit(meta);
		assertExpectedCommit(commit, expected);

		let verifiedHash: LtHash | undefined;

		const records = (async function* (): AsyncGenerator<VerifiedSpaceRepoEntry, void, void> {
			const lthash = new LtHash();
			let prevKey: Uint8Array | undefined;

			try {
				for await (const entry of starReader) {
					const rec = decodeVerifiedEntry(entry.key, entry.value, prevKey);
					prevKey = entry.key;

					lthash.addRecord(rec.collection, rec.rkey, rec.cid);
					yield rec;
				}

				if (!equals(lthash.digestSync(), commit.data)) {
					throw new SpaceRepoVerificationError(`records do not match the commit data`);
				}

				verifiedHash = lthash;
			} catch (err) {
				if (err instanceof SpaceRepoVerificationError) {
					throw err;
				}
				throw new SpaceRepoVerificationError(
					`invalid repo archive: ${err instanceof Error ? err.message : String(err)}`,
					{ cause: err },
				);
			} finally {
				await starReader.dispose();
			}
		})();

		return {
			commit,
			records,
			lthash() {
				if (verifiedHash === undefined) {
					throw new SpaceRepoVerificationError(`repo stream has not been completely verified`);
				}
				return verifiedHash;
			},
			dispose: () => starReader.dispose(),
			[Symbol.asyncDispose]: () => starReader[Symbol.asyncDispose](),
		};
	} catch (err) {
		await starReader.dispose();
		throw err;
	}
};

/**
 * reads and verifies a complete space repository STAR archive into memory.
 *
 * @param source STAR archive bytes or byte stream
 * @param expected optional expected commit fields to enforce
 * @returns verified commit, `LtHash`, and records
 * @throws {SpaceRepoVerificationError} if the archive or any record fails verification
 */
export const collectSpaceRepo = async (
	source: SpaceArchiveSource,
	expected?: ExpectedSpaceRepoCommit,
): Promise<{
	commit: SpaceRepoCommit;
	lthash: LtHash;
	records: VerifiedSpaceRepoEntry[];
}> => {
	const reader = await readSpaceRepo(source, expected);
	const records: VerifiedSpaceRepoEntry[] = [];

	try {
		for await (const rec of reader.records) {
			records.push(rec);
		}
		return {
			commit: reader.commit,
			lthash: reader.lthash(),
			records,
		};
	} finally {
		await reader.dispose();
	}
};

/**
 * encodes a single record to DAG-CBOR and computes its CIDv1.
 *
 * @param collection record collection NSID
 * @param rkey record key
 * @param value record object to encode
 * @returns encoded record bytes and computed CID
 */
export const serializeSpaceRecord = (
	collection: Nsid,
	rkey: RecordKey,
	value: Record<string, unknown>,
): SerializedSpaceRecord & { cid: CID.Cid } => {
	const bytes = CBOR.encode(value);
	const cid = CID.createSync(CID.CODEC_DCBOR, bytes);
	return { collection, rkey, bytes, cid };
};

const assertEntrySize = (path: string, key: Uint8Array, value: Uint8Array): void => {
	if (key.byteLength > MAX_KEY_SIZE) {
		throw new SpaceRepoVerificationError(`record path exceeds ${MAX_KEY_SIZE} bytes: ${path}`);
	}
	if (value.byteLength > MAX_RECORD_SIZE) {
		throw new SpaceRepoVerificationError(`record value exceeds ${MAX_RECORD_SIZE} bytes at ${path}`);
	}
};

/**
 * streams a space repository as a STAR archive. records must be yielded in strict UTF-8 path order.
 *
 * @param commit repository commit metadata
 * @param records pre-encoded records in strict UTF-8 `{collection}/{rkey}` order
 * @returns async generator yielding STAR archive chunks
 * @throws {SpaceRepoVerificationError} if records are duplicated, out of order, or exceed profile size limits
 */
export async function* writeSpaceRepoStream(
	commit: SpaceRepoCommit,
	records: AsyncIterable<SerializedSpaceRecord> | Iterable<SerializedSpaceRecord>,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	const meta: STAR.StarMeta = {
		$type: SPACE_REPO_STAR_TYPE,
		ver: commit.ver,
		space: commit.space,
		repo: commit.repo,
		rev: commit.rev,
		data: CBOR.toBytes(commit.data),
	};

	const pairs = (async function* (): AsyncGenerator<STAR.StarPair> {
		let prevKey: Uint8Array | undefined;

		for await (const { collection, rkey, bytes } of records) {
			const path = formatRecordPath(collection, rkey);
			const key = encodeUtf8(path);

			assertEntrySize(path, key, bytes);

			if (prevKey !== undefined && compare(key, prevKey) <= 0) {
				throw new SpaceRepoVerificationError(`records out of order at ${path}`);
			}
			prevKey = key;

			yield { key, value: bytes };
		}
	})();

	yield* STAR.writeStarStream(meta, pairs);
}

/**
 * encodes, sorts, hashes, and serializes a space repository into a complete STAR archive buffer.
 *
 * @param options space, repo, rev, and records to include
 * @returns computed commit, 2048-byte `LtHash` state, and complete STAR archive bytes
 * @throws {SpaceRepoVerificationError} if two records share the same `{collection}/{rkey}` path or exceed
 *   profile size limits
 */
export const writeSpaceRepoArchive = async (options: {
	space: SpaceRef;
	repo: Did;
	rev: Tid;
	records: Iterable<SpaceRepoRecordInput>;
}): Promise<{
	commit: SpaceRepoCommit;
	state: Uint8Array<ArrayBuffer>;
	archive: Uint8Array<ArrayBuffer>;
}> => {
	const lthash = new LtHash();
	const encoded: { path: string; key: Uint8Array<ArrayBuffer>; value: Uint8Array<ArrayBuffer> }[] = [];

	for (const { collection, rkey, value } of options.records) {
		const path = formatRecordPath(collection, rkey);
		const key = encodeUtf8(path);
		const bytes = CBOR.encode(value);

		assertEntrySize(path, key, bytes);

		const cid = CID.createSync(CID.CODEC_DCBOR, bytes);

		lthash.addRecord(collection, rkey, cid);
		encoded.push({ path, key, value: bytes });
	}

	encoded.sort((a, b) => compare(a.key, b.key));

	for (let i = 1; i < encoded.length; i++) {
		if (compare(encoded[i]!.key, encoded[i - 1]!.key) === 0) {
			throw new SpaceRepoVerificationError(`duplicate record path: ${encoded[i]!.path}`);
		}
	}

	const data = lthash.digestSync();
	const commit: SpaceRepoCommit = {
		ver: SPACE_COMMIT_VERSION,
		space: options.space,
		repo: options.repo,
		rev: options.rev,
		data,
	};

	const meta: STAR.StarMeta = {
		$type: SPACE_REPO_STAR_TYPE,
		ver: commit.ver,
		space: commit.space,
		repo: commit.repo,
		rev: commit.rev,
		data: CBOR.toBytes(commit.data),
	};

	const chunks: Uint8Array[] = [];
	for await (const chunk of STAR.writeStarStream(meta, encoded)) {
		chunks.push(chunk);
	}

	return {
		commit,
		state: lthash.state(),
		archive: concat(chunks),
	};
};
