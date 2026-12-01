import * as CBOR from '@atcute/cbor';
import { type Did, type SpaceRef, type Tid, isDid, isSpaceRef, isTid } from '@atcute/lexicons/syntax';
import * as STAR from '@atcute/star';
import { compare, concat, decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

import { type Result, SpaceMetaArchiveError } from './errors.ts';

/** STAR `$type` for space metadata archives */
export const SPACE_META_STAR_TYPE = 'atproto-space-meta';

/** current space metadata archive version */
export const SPACE_META_VERSION = 1;

/** STAR reader limits for space metadata archives */
export const SPACE_META_STAR_LIMITS: STAR.StarReaderOptions = {
	maxMetaLength: 64 * 1024,
	maxKeyLength: 4 * 1024,
	maxValueLength: 1024 * 1024,
};

/** an opaque policy-state entry in a space metadata archive */
export interface SpaceMetaPolicyStateEntry {
	readonly key: string;
	readonly value: Record<string, unknown>;
}

/** a writer entry in a space metadata archive */
export interface SpaceMetaWriter {
	readonly did: Did;
	readonly repoRev: Tid;
	readonly data: Uint8Array;
	readonly spaceRev: Tid;
}

/** a space authority's host-side state for one space, carried across host migrations */
export interface SpaceMetaArchive {
	readonly space: SpaceRef;
	readonly policy: Record<string, unknown>;
	readonly policyState: SpaceMetaPolicyStateEntry[];
	readonly writers: SpaceMetaWriter[];
}

const POLICY_KEY = 'policy';
const WRITER_KEY_PREFIX = 'writer/';

const SECTION_ORDER = {
	policy: 0,
	policyState: 1,
	writers: 2,
} as const;

type Section = keyof typeof SECTION_ORDER;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

const sectionOf = (key: string): Section => {
	if (key === POLICY_KEY) {
		return 'policy';
	}
	if (key.startsWith(WRITER_KEY_PREFIX)) {
		return 'writers';
	}
	return 'policyState';
};

const parseMetaHeader = (meta: unknown): Result<SpaceRef, SpaceMetaArchiveError> => {
	if (!isPlainObject(meta)) {
		return {
			ok: false,
			error: new SpaceMetaArchiveError(`invalid space meta archive metadata: expected object`),
		};
	}

	if (meta.$type !== SPACE_META_STAR_TYPE) {
		return {
			ok: false,
			error: new SpaceMetaArchiveError(`invalid space meta archive metadata: unexpected $type`),
		};
	}

	if (meta.ver !== SPACE_META_VERSION) {
		return {
			ok: false,
			error: new SpaceMetaArchiveError(`invalid space meta archive metadata: unsupported ver`),
		};
	}

	if (typeof meta.space !== 'string' || !isSpaceRef(meta.space)) {
		return {
			ok: false,
			error: new SpaceMetaArchiveError(`invalid space meta archive metadata: invalid space`),
		};
	}

	return { ok: true, value: meta.space };
};

const parseWriter = (
	key: string,
	value: Record<string, unknown>,
): Result<SpaceMetaWriter, SpaceMetaArchiveError> => {
	const did = key.slice(WRITER_KEY_PREFIX.length);
	if (!isDid(did)) {
		return { ok: false, error: new SpaceMetaArchiveError(`invalid DID in writer key: ${key}`) };
	}

	if (typeof value.repoRev !== 'string' || !isTid(value.repoRev)) {
		return { ok: false, error: new SpaceMetaArchiveError(`invalid writer: invalid "repoRev"`) };
	}

	if (!CBOR.isBytes(value.data)) {
		return { ok: false, error: new SpaceMetaArchiveError(`invalid writer: invalid "data"`) };
	}

	if (typeof value.spaceRev !== 'string' || !isTid(value.spaceRev)) {
		return { ok: false, error: new SpaceMetaArchiveError(`invalid writer: invalid "spaceRev"`) };
	}

	return {
		ok: true,
		value: {
			did,
			repoRev: value.repoRev,
			data: CBOR.fromBytes(value.data),
			spaceRev: value.spaceRev,
		},
	};
};

const decodeMap = (
	key: string,
	bytes: Uint8Array,
): Result<Record<string, unknown>, SpaceMetaArchiveError> => {
	let decoded: unknown;
	try {
		decoded = CBOR.decode(bytes);
	} catch (cause) {
		return { ok: false, error: new SpaceMetaArchiveError(`invalid cbor at ${key}`, { cause }) };
	}

	if (!isPlainObject(decoded)) {
		return { ok: false, error: new SpaceMetaArchiveError(`value at ${key} is not a map`) };
	}

	return { ok: true, value: decoded };
};

interface ReadAccumulator {
	section: Section | undefined;
	prevKey: Uint8Array | undefined;
	policy: Record<string, unknown> | undefined;
	policyState: SpaceMetaPolicyStateEntry[];
	writers: SpaceMetaWriter[];
}

const createAccumulator = (): ReadAccumulator => ({
	section: undefined,
	prevKey: undefined,
	policy: undefined,
	policyState: [],
	writers: [],
});

const consumeEntry = (
	acc: ReadAccumulator,
	rawKey: Uint8Array,
	rawValue: Uint8Array,
): SpaceMetaArchiveError | undefined => {
	let key: string;
	try {
		key = decodeUtf8From(rawKey);
	} catch (cause) {
		return new SpaceMetaArchiveError(`invalid UTF-8 key`, { cause });
	}

	const keySection = sectionOf(key);
	if (keySection !== acc.section) {
		if (acc.section !== undefined && SECTION_ORDER[keySection] < SECTION_ORDER[acc.section]) {
			return new SpaceMetaArchiveError(`section out of order at ${key}`);
		}
		acc.section = keySection;
		acc.prevKey = undefined;
	}

	if (acc.prevKey !== undefined && compare(rawKey, acc.prevKey) <= 0) {
		return new SpaceMetaArchiveError(`duplicate or out-of-order key: ${key}`);
	}
	acc.prevKey = rawKey;

	const decoded = decodeMap(key, rawValue);
	if (!decoded.ok) {
		return decoded.error;
	}

	switch (keySection) {
		case 'policy': {
			acc.policy = decoded.value;
			break;
		}
		case 'policyState': {
			acc.policyState.push({ key, value: decoded.value });
			break;
		}
		case 'writers': {
			const parsed = parseWriter(key, decoded.value);
			if (!parsed.ok) {
				return parsed.error;
			}
			acc.writers.push(parsed.value);
			break;
		}
	}

	return undefined;
};

/**
 * synchronously reads and validates a space metadata STAR archive from a `Uint8Array`.
 *
 * @param buffer STAR archive bytes
 * @returns parsed space metadata archive or an error
 */
export const readSpaceMetaArchive = (buffer: Uint8Array): Result<SpaceMetaArchive, SpaceMetaArchiveError> => {
	let starReader: STAR.SyncStarReader;
	try {
		starReader = STAR.fromUint8Array(buffer, SPACE_META_STAR_LIMITS);
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceMetaArchiveError(
				`invalid space meta archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			),
		};
	}

	const parsedMeta = parseMetaHeader(starReader.meta);
	if (!parsedMeta.ok) {
		return parsedMeta;
	}

	const acc = createAccumulator();

	try {
		for (const entry of starReader) {
			const err = consumeEntry(acc, entry.key, entry.value);
			if (err) {
				return { ok: false, error: err };
			}
		}
	} catch (cause) {
		return {
			ok: false,
			error: new SpaceMetaArchiveError(
				`invalid space meta archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			),
		};
	}

	if (acc.policy === undefined) {
		return { ok: false, error: new SpaceMetaArchiveError(`missing policy`) };
	}

	return {
		ok: true,
		value: {
			space: parsedMeta.value,
			policy: acc.policy,
			policyState: acc.policyState,
			writers: acc.writers,
		},
	};
};

/**
 * reads and validates a space metadata STAR archive from a `ReadableStream`.
 *
 * @param stream STAR archive byte stream
 * @returns parsed space metadata archive or an error
 */
export const readSpaceMetaStream = async (
	stream: ReadableStream<Uint8Array>,
): Promise<Result<SpaceMetaArchive, SpaceMetaArchiveError>> => {
	const starReader = STAR.fromStream(stream, SPACE_META_STAR_LIMITS);

	try {
		let meta: STAR.StarMeta;
		try {
			meta = await starReader.meta();
		} catch (cause) {
			return {
				ok: false,
				error: new SpaceMetaArchiveError(
					`invalid space meta archive: ${cause instanceof Error ? cause.message : String(cause)}`,
					{ cause },
				),
			};
		}

		const parsedMeta = parseMetaHeader(meta);
		if (!parsedMeta.ok) {
			return parsedMeta;
		}

		const acc = createAccumulator();

		try {
			for await (const entry of starReader) {
				const err = consumeEntry(acc, entry.key, entry.value);
				if (err) {
					return { ok: false, error: err };
				}
			}
		} catch (cause) {
			return {
				ok: false,
				error: new SpaceMetaArchiveError(
					`invalid space meta archive: ${cause instanceof Error ? cause.message : String(cause)}`,
					{ cause },
				),
			};
		}

		if (acc.policy === undefined) {
			return { ok: false, error: new SpaceMetaArchiveError(`missing policy`) };
		}

		return {
			ok: true,
			value: {
				space: parsedMeta.value,
				policy: acc.policy,
				policyState: acc.policyState,
				writers: acc.writers,
			},
		};
	} finally {
		await starReader.dispose();
	}
};

const prepareSpaceMetaPairs = (
	archive: SpaceMetaArchive,
): { meta: STAR.StarMeta; pairs: STAR.StarPair[] } => {
	const meta: STAR.StarMeta = {
		$type: SPACE_META_STAR_TYPE,
		ver: SPACE_META_VERSION,
		space: archive.space,
	};

	const policyPair: STAR.StarPair = {
		key: encodeUtf8(POLICY_KEY),
		value: CBOR.encode(archive.policy),
	};

	const policyStatePairs: STAR.StarPair[] = archive.policyState.map(({ key, value }) => ({
		key: encodeUtf8(key),
		value: CBOR.encode(value),
	}));
	policyStatePairs.sort((a, b) => compare(a.key, b.key));

	const writerPairs: STAR.StarPair[] = archive.writers.map(({ did, repoRev, data, spaceRev }) => ({
		key: encodeUtf8(`${WRITER_KEY_PREFIX}${did}`),
		value: CBOR.encode({ repoRev, data: CBOR.toBytes(data), spaceRev }),
	}));
	writerPairs.sort((a, b) => compare(a.key, b.key));

	return {
		meta,
		pairs: [policyPair, ...policyStatePairs, ...writerPairs],
	};
};

/**
 * serializes a space metadata archive as a STAR byte stream, sorting each section by key.
 *
 * @param archive space metadata archive to serialize
 * @returns async generator yielding STAR archive chunks
 */
export async function* writeSpaceMetaStream(
	archive: SpaceMetaArchive,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
	const { meta, pairs } = prepareSpaceMetaPairs(archive);
	yield* STAR.writeStarStream(meta, pairs);
}

/**
 * serializes a space metadata archive into a complete STAR `Uint8Array`.
 *
 * @param archive space metadata archive to serialize
 * @returns complete STAR archive bytes
 */
export const writeSpaceMetaArchive = async (archive: SpaceMetaArchive): Promise<Uint8Array<ArrayBuffer>> => {
	const chunks: Uint8Array[] = [];
	for await (const chunk of writeSpaceMetaStream(archive)) {
		chunks.push(chunk);
	}
	return concat(chunks);
};
