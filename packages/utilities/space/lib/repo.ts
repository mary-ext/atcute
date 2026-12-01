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

import { type Result, SpaceRepoVerificationError } from './errors.ts';
import { LtHash, formatRecordPath, parseRecordPath } from './lthash.ts';

/** current space repository commit version */
export const SPACE_COMMIT_VERSION = 1;

/** STAR `$type` for space repository archives */
export const SPACE_REPO_STAR_TYPE = 'atproto-space-repo';

/** maximum DAG-CBOR encoded record size in bytes (1 MiB) */
export const MAX_RECORD_SIZE = 1024 * 1024;

/** STAR reader limits for space repository archives */
export const SPACE_REPO_STAR_LIMITS: STAR.StarReaderOptions = {
	maxMetaLength: 64 * 1024,
	maxKeyLength: 4 * 1024,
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
export interface StreamedSpaceRepoReader {
	readonly commit: SpaceRepoCommit;
	readonly records: AsyncGenerator<VerifiedSpaceRepoEntry, LtHash, void>;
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
 * @returns parsed commit or a verification error
 */
export const parseSpaceRepoCommit = (meta: unknown): Result<SpaceRepoCommit, SpaceRepoVerificationError> => {
	if (!isPlainObject(meta)) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid repo metadata: expected object`) };
	}

	if (meta.$type !== SPACE_REPO_STAR_TYPE) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`invalid repo metadata: unexpected $type`),
		};
	}

	if (meta.ver !== SPACE_COMMIT_VERSION) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`unsupported commit version: ${String(meta.ver)}`),
		};
	}

	if (typeof meta.space !== 'string' || !isSpaceRef(meta.space)) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid repo metadata: invalid space`) };
	}

	if (typeof meta.repo !== 'string' || !isDid(meta.repo)) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid repo metadata: invalid repo`) };
	}

	if (typeof meta.rev !== 'string' || !isTid(meta.rev)) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid repo metadata: invalid rev`) };
	}

	let data: Uint8Array;
	if (CBOR.isBytes(meta.data)) {
		data = CBOR.fromBytes(meta.data);
	} else {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid repo metadata: invalid data`) };
	}

	return {
		ok: true,
		value: {
			ver: SPACE_COMMIT_VERSION,
			space: meta.space,
			repo: meta.repo,
			rev: meta.rev,
			data,
		},
	};
};

const checkExpectedCommit = (
	commit: SpaceRepoCommit,
	expected?: ExpectedSpaceRepoCommit,
): SpaceRepoVerificationError | undefined => {
	if (!expected) {
		return undefined;
	}
	if (expected.space !== undefined && commit.space !== expected.space) {
		return new SpaceRepoVerificationError(`commit is for another space: ${commit.space}`);
	}
	if (expected.repo !== undefined && commit.repo !== expected.repo) {
		return new SpaceRepoVerificationError(`commit is for another repo: ${commit.repo}`);
	}
	if (expected.rev !== undefined && commit.rev !== expected.rev) {
		return new SpaceRepoVerificationError(`commit rev mismatch: ${commit.rev}`);
	}
	if (expected.data !== undefined && !equals(commit.data, expected.data)) {
		return new SpaceRepoVerificationError(`commit data mismatch`);
	}
	return undefined;
};

const decodeVerifiedEntry = (
	key: Uint8Array,
	value: Uint8Array,
	prevKey: Uint8Array | undefined,
): Result<VerifiedSpaceRepoEntry, SpaceRepoVerificationError> => {
	let path: string;
	try {
		path = decodeUtf8From(key);
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`invalid UTF-8 record path`, { cause }),
		};
	}

	const parsedPath = parseRecordPath(path);
	if (!parsedPath.ok) {
		return parsedPath;
	}

	if (prevKey !== undefined && compare(key, prevKey) <= 0) {
		return { ok: false, error: new SpaceRepoVerificationError(`records out of order at ${path}`) };
	}

	let decoded: unknown;
	try {
		decoded = CBOR.decode(value);
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(`invalid record cbor at ${path}`, { cause }),
		};
	}

	if (!isPlainObject(decoded)) {
		return { ok: false, error: new SpaceRepoVerificationError(`invalid record at ${path}`) };
	}

	const cid = CID.createSync(CID.CODEC_DCBOR, value);

	return {
		ok: true,
		value: {
			collection: parsedPath.value.collection,
			rkey: parsedPath.value.rkey,
			cid,
			rawValue: value,
			value: decoded,
		},
	};
};

/**
 * reads and verifies a space repository STAR archive from a byte stream.
 *
 * each record is folded into a running `LtHash` as `records` is drained, and the final digest is checked
 * against `commit.data` at the end of the archive. callers must drain `records` completely before trusting
 * yielded entries, and dispose the reader if stopping early.
 *
 * @param stream STAR archive byte stream
 * @param expected optional expected commit fields to enforce before streaming records
 * @returns streaming reader exposing the parsed commit and verified record generator
 * @throws {SpaceRepoVerificationError} if the header, commit metadata, entry ordering/encoding, or final
 *   `LtHash` is invalid
 */
export const readVerifiedSpaceRepoStream = async (
	stream: ReadableStream<Uint8Array>,
	expected?: ExpectedSpaceRepoCommit,
): Promise<StreamedSpaceRepoReader> => {
	const starReader = STAR.fromStream(stream, SPACE_REPO_STAR_LIMITS);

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

		const parsedCommit = parseSpaceRepoCommit(meta);
		if (!parsedCommit.ok) {
			throw parsedCommit.error;
		}

		const commit = parsedCommit.value;
		const mismatch = checkExpectedCommit(commit, expected);
		if (mismatch) {
			throw mismatch;
		}

		const records = (async function* (): AsyncGenerator<VerifiedSpaceRepoEntry, LtHash, void> {
			const lthash = new LtHash();
			let prevKey: Uint8Array | undefined;

			try {
				for await (const entry of starReader) {
					const decoded = decodeVerifiedEntry(entry.key, entry.value, prevKey);
					if (!decoded.ok) {
						throw decoded.error;
					}
					prevKey = entry.key;

					const rec = decoded.value;
					lthash.addRecord(rec.collection, rec.rkey, rec.cid);
					yield rec;
				}
			} catch (err) {
				if (err instanceof SpaceRepoVerificationError) {
					throw err;
				}
				throw new SpaceRepoVerificationError(
					`invalid repo archive: ${err instanceof Error ? err.message : String(err)}`,
					{ cause: err },
				);
			}

			if (!equals(lthash.digestSync(), commit.data)) {
				throw new SpaceRepoVerificationError(`records do not match the commit data`);
			}

			return lthash;
		})();

		return {
			commit,
			records,
			dispose: () => starReader.dispose(),
			[Symbol.asyncDispose]: () => starReader[Symbol.asyncDispose](),
		};
	} catch (err) {
		await starReader.dispose();
		throw err;
	}
};

/**
 * synchronously reads and verifies a complete space repository STAR archive from a `Uint8Array`.
 *
 * @param buffer complete STAR archive bytes
 * @param expected optional expected commit fields to enforce
 * @returns verified commit, 2048-byte `LtHash` state, and records, or a verification error
 */
export const readVerifiedSpaceRepo = (
	buffer: Uint8Array,
	expected?: ExpectedSpaceRepoCommit,
): Result<
	{ commit: SpaceRepoCommit; state: Uint8Array<ArrayBuffer>; records: VerifiedSpaceRepoEntry[] },
	SpaceRepoVerificationError
> => {
	let starReader: STAR.SyncStarReader;
	try {
		starReader = STAR.fromUint8Array(buffer, SPACE_REPO_STAR_LIMITS);
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(
				`invalid repo archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			),
		};
	}

	const parsedCommit = parseSpaceRepoCommit(starReader.meta);
	if (!parsedCommit.ok) {
		return parsedCommit;
	}

	const commit = parsedCommit.value;
	const mismatch = checkExpectedCommit(commit, expected);
	if (mismatch) {
		return { ok: false, error: mismatch };
	}

	const lthash = new LtHash();
	const records: VerifiedSpaceRepoEntry[] = [];
	let prevKey: Uint8Array | undefined;

	try {
		for (const entry of starReader) {
			const decoded = decodeVerifiedEntry(entry.key, entry.value, prevKey);
			if (!decoded.ok) {
				return decoded;
			}
			prevKey = entry.key;

			const rec = decoded.value;
			lthash.addRecord(rec.collection, rec.rkey, rec.cid);
			records.push(rec);
		}
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceRepoVerificationError(
				`invalid repo archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			),
		};
	}

	if (!equals(lthash.digestSync(), commit.data)) {
		return { ok: false, error: new SpaceRepoVerificationError(`records do not match the commit data`) };
	}

	return {
		ok: true,
		value: {
			commit,
			state: lthash.state(),
			records,
		},
	};
};

/**
 * reads and verifies a complete space repository STAR archive from a `Uint8Array` or `ReadableStream`.
 *
 * @param source STAR archive bytes or byte stream
 * @param expected optional expected commit fields to enforce
 * @returns verified commit, 2048-byte `LtHash` state, and records, or a verification error
 */
export const collectVerifiedSpaceRepo = async (
	source: Uint8Array | ReadableStream<Uint8Array>,
	expected?: ExpectedSpaceRepoCommit,
): Promise<
	Result<
		{ commit: SpaceRepoCommit; state: Uint8Array<ArrayBuffer>; records: VerifiedSpaceRepoEntry[] },
		SpaceRepoVerificationError
	>
> => {
	if (source instanceof Uint8Array) {
		return readVerifiedSpaceRepo(source, expected);
	}

	try {
		const reader = await readVerifiedSpaceRepoStream(source, expected);
		const records: VerifiedSpaceRepoEntry[] = [];

		try {
			while (true) {
				const next = await reader.records.next();
				if (next.done) {
					return {
						ok: true,
						value: {
							commit: reader.commit,
							state: next.value.state(),
							records,
						},
					};
				}
				records.push(next.value);
			}
		} finally {
			await reader.dispose();
		}
	} catch (err) {
		if (err instanceof SpaceRepoVerificationError) {
			return { ok: false, error: err };
		}
		return {
			ok: false,
			error: new SpaceRepoVerificationError(
				`invalid repo archive: ${err instanceof Error ? err.message : String(err)}`,
				{ cause: err },
			),
		};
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

/**
 * streams a space repository as a STAR archive. records must be yielded in strict UTF-8 path order.
 *
 * @param commit repository commit metadata
 * @param records pre-encoded records in strict UTF-8 `{collection}/{rkey}` order
 * @returns async generator yielding STAR archive chunks
 * @throws {SpaceRepoVerificationError} if records are duplicated or out of order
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
 * @throws {SpaceRepoVerificationError} if two records share the same `{collection}/{rkey}` path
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
