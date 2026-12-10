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

/** space commit version */
export const SPACE_COMMIT_VERSION = 1;

/** STAR `$type` for space repository archives */
export const SPACE_REPO_STAR_TYPE = 'atproto-space-repo';

const MAX_KEY_SIZE = 4 * 1024;

/** maximum encoded record size in bytes (1 MiB) */
export const MAX_RECORD_SIZE = 1024 * 1024;

/** STAR reader limits for space repository archives */
export const SPACE_REPO_STAR_LIMITS: STAR.StarReaderOptions = {
	maxMetaLength: 64 * 1024,
	maxKeyLength: MAX_KEY_SIZE,
	maxValueLength: MAX_RECORD_SIZE,
};

/** space repository commit */
export interface SpaceRepoCommit {
	/** commit version */
	readonly ver: 1;
	/** space ref */
	readonly space: SpaceRef;
	/** repo owner DID */
	readonly repo: Did;
	/** commit revision */
	readonly rev: Tid;
	/** 32-byte `LtHash` digest */
	readonly data: Uint8Array;
}

/** record yielded from a space repository archive */
export interface VerifiedSpaceRepoEntry<T = Record<string, unknown>> {
	/** record collection */
	readonly collection: Nsid;
	/** record key */
	readonly rkey: RecordKey;
	/** record CID */
	readonly cid: CID.Cid;
	/** raw DAG-CBOR bytes */
	readonly rawValue: Uint8Array;
	/** decoded record */
	readonly value: T;
}

/** record input for {@link writeSpaceRepoArchive} */
export interface SpaceRepoRecordInput {
	/** record collection */
	readonly collection: Nsid;
	/** record key */
	readonly rkey: RecordKey;
	/** record value */
	readonly value: Record<string, unknown>;
}

/** pre-encoded record for {@link writeSpaceRepoStream} */
export interface SerializedSpaceRecord {
	/** record collection */
	readonly collection: Nsid;
	/** record key */
	readonly rkey: RecordKey;
	/** DAG-CBOR record bytes */
	readonly bytes: Uint8Array;
}

/** expected commit constraints for {@link readSpaceRepo} and {@link collectSpaceRepo} */
export interface ExpectedSpaceRepoCommit {
	/** expected space ref */
	readonly space?: SpaceRef;
	/** expected repo owner DID */
	readonly repo?: Did;
	/** expected commit revision */
	readonly rev?: Tid;
	/** expected 32-byte `LtHash` digest */
	readonly data?: Uint8Array;
}

/** streaming reader for a space repository STAR archive */
export interface SpaceRepoReader {
	/** parsed commit metadata */
	readonly commit: SpaceRepoCommit;
	/** async iterable of records */
	readonly records: AsyncIterable<VerifiedSpaceRepoEntry>;
	/**
	 * returns the computed `LtHash` after `records` has been drained
	 *
	 * @returns verified `LtHash`
	 * @throws {SpaceRepoVerificationError} if called before `records` finishes
	 */
	lthash(): LtHash;
	/** closes the underlying stream */
	dispose(): Promise<void>;
	/** closes the underlying stream */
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
 * parses a {@link SpaceRepoCommit} from decoded STAR metadata
 *
 * @param meta decoded STAR metadata
 * @returns parsed commit
 * @throws {SpaceRepoVerificationError} if `meta` is invalid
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
 * opens a streaming reader for a space repository STAR archive.
 *
 * `commit.data` is checked only when `records` finishes iterating; drain `records` completely before trusting
 * yielded entries, and dispose the reader if stopping early.
 *
 * @param source archive bytes or stream
 * @param expected expected commit fields
 * @returns streaming repository reader
 * @throws {SpaceRepoVerificationError} if the header, commit, entries, or final `LtHash` are invalid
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
 * reads a space repository STAR archive into memory
 *
 * @param source archive bytes or stream
 * @param expected expected commit fields
 * @returns commit, `LtHash`, and records
 * @throws {SpaceRepoVerificationError} if the archive or any record is invalid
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
 * encodes a record to DAG-CBOR and computes its CID
 *
 * @param collection record collection
 * @param rkey record key
 * @param value record value
 * @returns encoded record and CID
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
 * streams a space repository as a STAR archive. records must be in strict UTF-8 path order.
 *
 * @param commit repository commit
 * @param records pre-encoded records in UTF-8 `{collection}/{rkey}` order
 * @returns async generator of STAR archive chunks
 * @throws {SpaceRepoVerificationError} if records are duplicated, out of order, or exceed size limits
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
 * encodes, sorts, hashes, and serializes a space repository into a STAR archive
 *
 * @param options archive options
 * @returns commit, 2048-byte `LtHash` state, and STAR archive bytes
 * @throws {SpaceRepoVerificationError} if paths are duplicated or exceed size limits
 */
export const writeSpaceRepoArchive = async (options: {
	/** space ref */
	space: SpaceRef;
	/** repo owner DID */
	repo: Did;
	/** commit revision */
	rev: Tid;
	/** records to include */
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
