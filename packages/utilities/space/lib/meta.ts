import * as CBOR from '@atcute/cbor';
import { type Did, type SpaceRef, type Tid, isDid, isSpaceRef, isTid } from '@atcute/lexicons/syntax';
import * as STAR from '@atcute/star';
import { compare, concat, decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

import { SpaceMetaArchiveError } from './errors.ts';
import { type SpaceArchiveSource, toReadableStream } from './internal/stream.ts';

export type { SpaceArchiveSource };

/** STAR `$type` for space metadata archives */
export const SPACE_META_STAR_TYPE = 'atproto-space-meta';

/** space metadata archive version */
export const SPACE_META_VERSION = 1;

const MAX_KEY_SIZE = 4 * 1024;
const MAX_VALUE_SIZE = 1024 * 1024;

/** STAR reader limits for space metadata archives */
export const SPACE_META_STAR_LIMITS: STAR.StarReaderOptions = {
	maxMetaLength: 64 * 1024,
	maxKeyLength: MAX_KEY_SIZE,
	maxValueLength: MAX_VALUE_SIZE,
};

/** policy state entry in a space metadata archive */
export interface SpaceMetaPolicyStateEntry {
	/** entry key */
	readonly key: string;
	/** decoded entry value */
	readonly value: Record<string, unknown>;
}

/** writer entry in a space metadata archive */
export interface SpaceMetaWriter {
	/** writer DID */
	readonly did: Did;
	/** writer's latest repo revision */
	readonly repoRev: Tid;
	/** 32-byte `LtHash` digest */
	readonly data: Uint8Array;
	/** space revision */
	readonly spaceRev: Tid;
}

/** space metadata archive contents */
export interface SpaceMetaArchive {
	/** space ref */
	readonly space: SpaceRef;
	/** space policy */
	readonly policy: Record<string, unknown>;
	/** policy state entries */
	readonly policyState: SpaceMetaPolicyStateEntry[];
	/** writer entries */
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

const parseMetaHeader = (meta: unknown): SpaceRef => {
	if (!isPlainObject(meta)) {
		throw new SpaceMetaArchiveError(`invalid space meta archive metadata: expected object`);
	}

	if (meta.$type !== SPACE_META_STAR_TYPE) {
		throw new SpaceMetaArchiveError(`invalid space meta archive metadata: unexpected $type`);
	}

	if (meta.ver !== SPACE_META_VERSION) {
		throw new SpaceMetaArchiveError(`invalid space meta archive metadata: unsupported ver`);
	}

	if (typeof meta.space !== 'string' || !isSpaceRef(meta.space)) {
		throw new SpaceMetaArchiveError(`invalid space meta archive metadata: invalid space`);
	}

	return meta.space;
};

const parseWriter = (key: string, value: Record<string, unknown>): SpaceMetaWriter => {
	const did = key.slice(WRITER_KEY_PREFIX.length);
	if (!isDid(did)) {
		throw new SpaceMetaArchiveError(`invalid DID in writer key: ${key}`);
	}

	if (typeof value.repoRev !== 'string' || !isTid(value.repoRev)) {
		throw new SpaceMetaArchiveError(`invalid writer: invalid "repoRev"`);
	}

	if (!CBOR.isBytes(value.data)) {
		throw new SpaceMetaArchiveError(`invalid writer: invalid "data"`);
	}

	if (typeof value.spaceRev !== 'string' || !isTid(value.spaceRev)) {
		throw new SpaceMetaArchiveError(`invalid writer: invalid "spaceRev"`);
	}

	return {
		did,
		repoRev: value.repoRev,
		data: CBOR.fromBytes(value.data),
		spaceRev: value.spaceRev,
	};
};

const decodeMap = (key: string, bytes: Uint8Array): Record<string, unknown> => {
	let decoded: unknown;
	try {
		decoded = CBOR.decode(bytes);
	} catch (cause) {
		throw new SpaceMetaArchiveError(`invalid cbor at ${key}`, { cause });
	}

	if (!isPlainObject(decoded)) {
		throw new SpaceMetaArchiveError(`value at ${key} is not a map`);
	}

	return decoded;
};

/**
 * reads a space metadata STAR archive
 *
 * @param source archive bytes or stream
 * @returns parsed metadata archive
 * @throws {SpaceMetaArchiveError} if the archive is malformed, out of order, or missing required fields
 */
export const readSpaceMeta = async (source: SpaceArchiveSource): Promise<SpaceMetaArchive> => {
	const starReader = STAR.fromStream(toReadableStream(source), SPACE_META_STAR_LIMITS);

	try {
		let meta: STAR.StarMeta;
		try {
			meta = await starReader.meta();
		} catch (cause) {
			throw new SpaceMetaArchiveError(
				`invalid space meta archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			);
		}

		const space = parseMetaHeader(meta);

		let section: Section | undefined;
		let prevKey: Uint8Array | undefined;
		let policy: Record<string, unknown> | undefined;
		const policyState: SpaceMetaPolicyStateEntry[] = [];
		const writers: SpaceMetaWriter[] = [];

		try {
			for await (const entry of starReader) {
				let key: string;
				try {
					key = decodeUtf8From(entry.key);
				} catch (cause) {
					throw new SpaceMetaArchiveError(`invalid UTF-8 key`, { cause });
				}

				const keySection = sectionOf(key);
				if (keySection !== section) {
					if (section !== undefined && SECTION_ORDER[keySection] < SECTION_ORDER[section]) {
						throw new SpaceMetaArchiveError(`section out of order at ${key}`);
					}
					section = keySection;
					prevKey = undefined;
				}

				if (prevKey !== undefined && compare(entry.key, prevKey) <= 0) {
					throw new SpaceMetaArchiveError(`duplicate or out-of-order key: ${key}`);
				}
				prevKey = entry.key;

				const decoded = decodeMap(key, entry.value);

				switch (keySection) {
					case 'policy': {
						policy = decoded;
						break;
					}
					case 'policyState': {
						policyState.push({ key, value: decoded });
						break;
					}
					case 'writers': {
						writers.push(parseWriter(key, decoded));
						break;
					}
				}
			}
		} catch (cause) {
			if (cause instanceof SpaceMetaArchiveError) {
				throw cause;
			}
			throw new SpaceMetaArchiveError(
				`invalid space meta archive: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			);
		}

		if (policy === undefined) {
			throw new SpaceMetaArchiveError(`missing policy`);
		}

		return {
			space,
			policy,
			policyState,
			writers,
		};
	} finally {
		await starReader.dispose();
	}
};

const encodeMetaPair = (key: string, value: unknown): STAR.StarPair => {
	const keyBytes = encodeUtf8(key);
	if (keyBytes.byteLength > MAX_KEY_SIZE) {
		throw new SpaceMetaArchiveError(`entry key exceeds ${MAX_KEY_SIZE} bytes: ${key}`);
	}

	const valueBytes = CBOR.encode(value);
	if (valueBytes.byteLength > MAX_VALUE_SIZE) {
		throw new SpaceMetaArchiveError(`entry value exceeds ${MAX_VALUE_SIZE} bytes at ${key}`);
	}

	return { key: keyBytes, value: valueBytes };
};

/**
 * serializes a space metadata archive to STAR bytes, sorting each section by key
 *
 * @param archive metadata archive
 * @returns STAR archive bytes
 * @throws {SpaceMetaArchiveError} if an entry exceeds profile size limits
 */
export const writeSpaceMeta = async (archive: SpaceMetaArchive): Promise<Uint8Array<ArrayBuffer>> => {
	const meta: STAR.StarMeta = {
		$type: SPACE_META_STAR_TYPE,
		ver: SPACE_META_VERSION,
		space: archive.space,
	};

	const policyPair = encodeMetaPair(POLICY_KEY, archive.policy);

	const policyStatePairs: STAR.StarPair[] = archive.policyState.map(({ key, value }) =>
		encodeMetaPair(key, value),
	);
	policyStatePairs.sort((a, b) => compare(a.key, b.key));

	const writerPairs: STAR.StarPair[] = archive.writers.map(({ did, repoRev, data, spaceRev }) =>
		encodeMetaPair(`${WRITER_KEY_PREFIX}${did}`, { repoRev, data: CBOR.toBytes(data), spaceRev }),
	);
	writerPairs.sort((a, b) => compare(a.key, b.key));

	const chunks: Uint8Array[] = [];
	for await (const chunk of STAR.writeStarStream(meta, [policyPair, ...policyStatePairs, ...writerPairs])) {
		chunks.push(chunk);
	}
	return concat(chunks);
};
