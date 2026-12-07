import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import * as cbor from '@atcute/cbor';
import * as cid from '@atcute/cid';
import { isAtprotoDid } from '@atcute/identity';
import type { LexiconDoc } from '@atcute/lexicon-doc';
import { type AtprotoDid, isNsid } from '@atcute/lexicons/syntax';

import * as v from 'valibot';

import { type Diagnostic, formatErrorMessage } from './diagnostics.ts';
import { canonicalizeArrays, canonicalizeKeys, stripLexiconType } from './utils/canonicalize.ts';
import { valibotIssuesToDiagnostics } from './utils/valibot.ts';

export { stripLexiconType };

/** filename of the lexicon dependency lockfile, placed next to `lex.config.*` */
export const LOCKFILE_FILENAME = 'lex.lock.json';

/** current lockfile schema version */
export const LOCKFILE_VERSION = 1;

/** lockfile entry for a lexicon pulled from a git repository */
export interface GitLockEntry {
	/** source kind discriminant */
	type: 'git';
	/** git remote URL or path */
	remote: string;
	/** optional configured git ref (branch, tag, or commit) */
	ref?: string;
	/** resolved git commit SHA */
	rev: string;
	/** file path inside the git repository */
	path: string;
	/** DAG-CBOR CID of the canonicalized on-disk lexicon document */
	cid: string;
	/** optional list of NSIDs that transitively depend on this lexicon */
	requiredBy?: string[];
}

/** lockfile entry for a lexicon pulled via AT Protocol network resolution */
export interface AtprotoLockEntry {
	/** source kind discriminant */
	type: 'atproto';
	/** canonical AT-URI of the fetched `com.atproto.lexicon.schema` record */
	uri: string;
	/** verified authority DID */
	authority: AtprotoDid;
	/** verified PDS record CID returned by `LexiconSchemaResolver` */
	recordCid: string;
	/** DAG-CBOR CID of the canonicalized on-disk lexicon document */
	cid: string;
	/** optional list of NSIDs that transitively depend on this lexicon */
	requiredBy?: string[];
}

/** union of all supported lockfile entry shapes */
export type LockEntry = GitLockEntry | AtprotoLockEntry;

/** parsed representation of `lex.lock.json` */
export interface LexiconLockfile {
	/** schema version (always `1`) */
	version: 1;
	/** locked dependency entries keyed by NSID */
	dependencies: Record<string, LockEntry>;
}

/** result returned by `readLockfile` */
export interface ReadLockfileResult {
	/** absolute path to `lex.lock.json` */
	lockfilePath: string;
	/** whether `lex.lock.json` exists on disk */
	exists: boolean;
	/** parsed lockfile when present and valid */
	lockfile?: LexiconLockfile;
	/** diagnostics produced while reading or validating the lockfile */
	diagnostics: Diagnostic[];
}

const nonEmptyString = v.pipe(v.string(), v.nonEmpty(`must not be empty`));

const requiredBySchema = v.optional(v.array(nonEmptyString));

const gitLockEntrySchema = v.looseObject({
	type: v.literal('git'),
	remote: nonEmptyString,
	ref: v.optional(nonEmptyString),
	rev: nonEmptyString,
	path: nonEmptyString,
	cid: nonEmptyString,
	requiredBy: requiredBySchema,
});

const atprotoLockEntrySchema = v.looseObject({
	type: v.literal('atproto'),
	uri: nonEmptyString,
	authority: v.custom<AtprotoDid>(isAtprotoDid, `must be a valid atproto DID`),
	recordCid: nonEmptyString,
	cid: nonEmptyString,
	requiredBy: requiredBySchema,
});

const lockEntrySchema = v.union([gitLockEntrySchema, atprotoLockEntrySchema]);

const dependenciesRecordSchema: v.GenericSchema<unknown, Record<string, LockEntry>> = v.pipe(
	v.record(v.string(), lockEntrySchema),
	v.check((input) => {
		for (const key in input) {
			if (!isNsid(key)) {
				return false;
			}
		}
		return true;
	}, `dependency keys must be valid NSIDs`),
);

const lockfileSchema: v.GenericSchema<unknown, LexiconLockfile> = v.looseObject({
	version: v.literal(LOCKFILE_VERSION),
	dependencies: dependenciesRecordSchema,
});

/**
 * computes the DAG-CBOR CIDv1 integrity digest of a canonicalized lexicon document
 *
 * @param doc lexicon document to hash
 * @returns base32 CIDv1 string
 */
export const computeLexiconCid = async (doc: LexiconDoc): Promise<string> => {
	const canonical = canonicalizeKeys(canonicalizeArrays(doc));
	const bytes = cbor.encode(canonical);
	const created = await cid.create(cid.CODEC_DCBOR, bytes);
	return cid.toString(created);
};

/**
 * reads and validates `lex.lock.json` from the project root
 *
 * @param root absolute path to the project root directory
 * @returns parsed lockfile (when present and valid) and diagnostics
 */
export const readLockfile = async (root: string): Promise<ReadLockfileResult> => {
	const lockfilePath = path.join(root, LOCKFILE_FILENAME);

	let raw: string;
	try {
		raw = await fs.readFile(lockfilePath, 'utf8');
	} catch (err) {
		const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
		if (code === 'ENOENT') {
			return { lockfilePath, exists: false, diagnostics: [] };
		}
		return {
			lockfilePath,
			exists: true,
			diagnostics: [
				{
					severity: 'error',
					code: 'lockfile_read_error',
					message: `failed to read ${LOCKFILE_FILENAME}: ${formatErrorMessage(err)}`,
					location: { file: LOCKFILE_FILENAME },
				},
			],
		};
	}

	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (err) {
		return {
			lockfilePath,
			exists: true,
			diagnostics: [
				{
					severity: 'error',
					code: 'lockfile_invalid',
					message: `invalid JSON in ${LOCKFILE_FILENAME}: ${formatErrorMessage(err)}`,
					location: { file: LOCKFILE_FILENAME },
				},
			],
		};
	}

	const parsed = v.safeParse(lockfileSchema, json);
	if (!parsed.success) {
		return {
			lockfilePath,
			exists: true,
			diagnostics: valibotIssuesToDiagnostics(parsed.issues, {
				code: 'lockfile_invalid',
				prefix: `invalid ${LOCKFILE_FILENAME}`,
				file: LOCKFILE_FILENAME,
			}),
		};
	}

	return {
		lockfilePath,
		exists: true,
		lockfile: parsed.output,
		diagnostics: [],
	};
};

const normalizeRequiredBy = (requiredBy?: readonly string[]): string[] | undefined => {
	if (requiredBy === undefined || requiredBy.length === 0) {
		return undefined;
	}
	const unique = [...new Set(requiredBy)].toSorted();
	return unique.length > 0 ? unique : undefined;
};

const normalizeEntry = (entry: LockEntry): LockEntry => {
	const requiredBy = normalizeRequiredBy(entry.requiredBy);
	switch (entry.type) {
		case 'git': {
			return {
				type: 'git',
				remote: entry.remote,
				...(entry.ref !== undefined ? { ref: entry.ref } : undefined),
				rev: entry.rev,
				path: entry.path,
				cid: entry.cid,
				...(requiredBy !== undefined ? { requiredBy } : undefined),
			};
		}
		case 'atproto': {
			return {
				type: 'atproto',
				uri: entry.uri,
				authority: entry.authority,
				recordCid: entry.recordCid,
				cid: entry.cid,
				...(requiredBy !== undefined ? { requiredBy } : undefined),
			};
		}
	}
};

/**
 * serializes a lockfile with deterministically sorted NSID keys and canonical field order
 *
 * @param lockfile lockfile object to serialize
 * @returns JSON string terminated with a newline
 */
export const serializeLockfile = (lockfile: LexiconLockfile): string => {
	const sortedEntries: Record<string, LockEntry> = {};
	const nsids = Object.keys(lockfile.dependencies).toSorted();

	for (const nsid of nsids) {
		const entry = lockfile.dependencies[nsid];
		if (entry !== undefined) {
			sortedEntries[nsid] = normalizeEntry(entry);
		}
	}

	return (
		JSON.stringify(
			{
				version: LOCKFILE_VERSION,
				dependencies: sortedEntries,
			},
			null,
			2,
		) + '\n'
	);
};

/**
 * checks whether a POSIX-style relative path matches a list of glob patterns (supporting `!` negations)
 *
 * @param relPath relative path to test
 * @param patterns positive and `!`-prefixed negative glob patterns
 * @returns true if at least one positive pattern matches and no negative pattern excludes it
 */
export const matchesGlobPatterns = (relPath: string, patterns: readonly string[]): boolean => {
	const normalized = relPath.replaceAll('\\', '/');
	let matched = false;

	for (const pattern of patterns) {
		if (pattern.startsWith('!')) {
			if (path.posix.matchesGlob(normalized, pattern.slice(1))) {
				return false;
			}
		} else if (path.posix.matchesGlob(normalized, pattern)) {
			matched = true;
		}
	}

	return matched;
};
