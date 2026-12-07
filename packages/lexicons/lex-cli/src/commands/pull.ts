import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { isAtprotoDid } from '@atcute/identity';
import { type LexiconDoc, findExternalReferences, parseLexiconRef } from '@atcute/lexicon-doc';
import { type Nsid, isHandle, isNsid } from '@atcute/lexicons/syntax';

import type { ImportMapping } from '../codegen.ts';
import { type AtprotoAuthoritySourceConfig, type GitSourceConfig, loadConfig } from '../config.ts';
import {
	type CommandOutcome,
	type Diagnostic,
	EXIT_DRIFT,
	EXIT_ERROR,
	EXIT_OK,
	formatErrorMessage,
	hasErrors,
} from '../diagnostics.ts';
import type { Formatter } from '../formatter.ts';
import { isExternallyMapped, resolveExternalMappings } from '../imports.ts';
import { loadLexiconFiles, parseLexiconJson } from '../lexicon-loader.ts';
import {
	type AtprotoLockEntry,
	type GitLockEntry,
	LOCKFILE_FILENAME,
	LOCKFILE_VERSION,
	type LexiconLockfile,
	type LockEntry,
	computeLexiconCid,
	matchesGlobPatterns,
	readLockfile,
	serializeLockfile,
	stripLexiconType,
} from '../lockfile.ts';
import type { AtprotoPullResolvers } from '../pull-sources/atproto.ts';
import { isValidLexiconPattern, matchesLexiconPattern } from '../utils/nsid-pattern.ts';

const MAX_TRANSITIVE_DEPS = 200;

/** execution mode for `runPull` */
export type PullMode = 'sync' | 'update' | 'frozen';

/** options for syncing, updating, or verifying vendored lexicon dependencies */
export interface PullOptions {
	/** explicit path to `lex.config.{ts,js}` */
	configPath?: string;
	/** working directory for config discovery */
	cwd?: string;
	/** re-resolve matching sources/NSIDs from upstream and update files and `lex.lock.json` */
	update?: boolean;
	/** optional NSID or `.*` wildcard patterns scoping `--update` */
	patterns?: string[];
	/** read-only offline check verifying config and on-disk files match `lex.lock.json` */
	frozen?: boolean;
}

/** summary payload returned by `runPull` */
export interface PullResult {
	/** active pull mode */
	mode: PullMode;
	/** absolute path to `dependencies.outdir` */
	outdir: string;
	/** absolute path to `lex.lock.json` */
	lockfilePath: string;
	/** NSIDs newly added to `dependencies.outdir` */
	added: Nsid[];
	/** NSIDs updated or restored on disk */
	updated: Nsid[];
	/** NSIDs removed because they are no longer configured */
	removed: Nsid[];
	/** NSIDs already locked and intact on disk */
	unchanged: Nsid[];
	/** NSIDs preserved intact after an upstream fetch error */
	preserved: Nsid[];
}

// #region helpers

const nsidToOutdirPath = (outdir: string, nsid: Nsid): string => {
	return path.join(outdir, `${nsid.replaceAll('.', '/')}.json`);
};

const nsidToRelativeOutdirPath = (nsid: Nsid): string => {
	return `${nsid.replaceAll('.', '/')}.json`;
};

const readDiskDoc = async (
	outdir: string,
	nsid: Nsid,
): Promise<{ doc: LexiconDoc; cid: string } | undefined> => {
	const filepath = nsidToOutdirPath(outdir, nsid);
	let raw: string;
	try {
		raw = await fs.readFile(filepath, 'utf8');
	} catch {
		return undefined;
	}

	const parsed = parseLexiconJson(raw, nsidToRelativeOutdirPath(nsid));
	if (parsed.doc === undefined || parsed.doc.id !== nsid) {
		return undefined;
	}

	const cid = await computeLexiconCid(parsed.doc);
	return { doc: parsed.doc, cid };
};

const listJsonFilesInDir = async (dir: string): Promise<string[]> => {
	try {
		const stat = await fs.stat(dir);
		if (!stat.isDirectory()) {
			return [];
		}
	} catch {
		return [];
	}

	const files: string[] = [];
	for await (const filename of fs.glob(['**/*.json'], { cwd: dir })) {
		const absolute = path.join(dir, filename);
		try {
			const stat = await fs.stat(absolute);
			if (stat.isFile()) {
				files.push(filename.replaceAll('\\', '/'));
			}
		} catch {
			// ignore unreadable entries
		}
	}
	files.sort();
	return files;
};

const pruneEmptyDirs = async (dir: string, stopAt: string): Promise<void> => {
	let current = dir;
	while (current !== stopAt && current.startsWith(stopAt + path.sep)) {
		try {
			const entries = await fs.readdir(current);
			if (entries.length > 0) {
				break;
			}
			await fs.rmdir(current);
		} catch {
			break;
		}
		current = path.dirname(current);
	}
};

const matchesGitSource = (entry: LockEntry, source: GitSourceConfig): entry is GitLockEntry => {
	return (
		entry.type === 'git' &&
		entry.remote === source.remote &&
		(entry.ref ?? undefined) === (source.ref ?? undefined) &&
		matchesGlobPatterns(entry.path, source.pattern)
	);
};

const matchesAnyPattern = (nsid: Nsid, patterns: readonly string[]): boolean => {
	return patterns.some((pattern) => matchesLexiconPattern(nsid, pattern));
};

const matchesAuthoritySource = (
	nsid: Nsid,
	entry: LockEntry,
	source: AtprotoAuthoritySourceConfig,
	claimedNsids: ReadonlySet<Nsid>,
	resolvedAuthorityDid?: string,
): entry is AtprotoLockEntry => {
	if (entry.type !== 'atproto') {
		return false;
	}
	if (entry.requiredBy !== undefined && entry.requiredBy.length > 0) {
		return false;
	}
	if (claimedNsids.has(nsid)) {
		return false;
	}
	let expectedDid = resolvedAuthorityDid;
	if (expectedDid === undefined && isAtprotoDid(source.authority)) {
		expectedDid = source.authority;
	}
	if (expectedDid !== undefined && entry.authority !== expectedDid) {
		return false;
	}
	if (source.pattern && !matchesAnyPattern(nsid, source.pattern)) {
		return false;
	}
	return true;
};

const extractExternalNsids = (doc: LexiconDoc): Nsid[] => {
	const nsids = new Set<Nsid>();
	for (const ref of findExternalReferences(doc)) {
		try {
			nsids.add(parseLexiconRef(ref).nsid);
		} catch {
			// skip invalid refs
		}
	}
	return [...nsids].toSorted();
};

// #endregion

// #region frozen mode

const runPullFrozen = async (
	config: NonNullable<Awaited<ReturnType<typeof loadConfig>>['config']>,
	outdir: string,
	lockfilePath: string,
	diagnostics: Diagnostic[],
): Promise<CommandOutcome<PullResult>> => {
	const depsConfig = config.dependencies!;
	const unchanged: Nsid[] = [];

	const result: PullResult = {
		mode: 'frozen',
		outdir,
		lockfilePath,
		added: [],
		updated: [],
		removed: [],
		unchanged,
		preserved: [],
	};

	const lockRead = await readLockfile(config.root);
	diagnostics.push(...lockRead.diagnostics);

	if (!lockRead.exists) {
		diagnostics.push({
			severity: 'error',
			code: 'lockfile_missing',
			message: `${LOCKFILE_FILENAME} not found`,
			hint: `run "lex-cli pull" to fetch dependencies and create ${LOCKFILE_FILENAME}`,
			location: { file: LOCKFILE_FILENAME },
		});
		return { ok: false, exitCode: EXIT_DRIFT, diagnostics, result };
	}

	if (lockRead.lockfile === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
	}

	const lockDeps = lockRead.lockfile.dependencies;
	const lockNsids = Object.keys(lockDeps).filter(isNsid).toSorted();
	const expectedFiles = new Set<string>();
	const diskDocs = new Map<Nsid, LexiconDoc>();
	let drifted = false;

	for (const nsid of lockNsids) {
		const entry = lockDeps[nsid]!;
		const relPath = nsidToRelativeOutdirPath(nsid);
		const displayPath = path.join(depsConfig.outdir, relPath);
		expectedFiles.add(relPath);

		const filepath = nsidToOutdirPath(outdir, nsid);
		let raw: string;
		try {
			raw = await fs.readFile(filepath, 'utf8');
		} catch {
			drifted = true;
			diagnostics.push({
				severity: 'error',
				code: 'lockfile_file_missing',
				message: `locked dependency "${nsid}" is missing on disk`,
				hint: `run "lex-cli pull" to restore missing dependencies`,
				location: { file: displayPath, nsid },
			});
			continue;
		}

		const parsed = parseLexiconJson(raw, displayPath);
		if (parsed.doc === undefined || parsed.doc.id !== nsid) {
			drifted = true;
			diagnostics.push({
				severity: 'error',
				code: 'lockfile_cid_mismatch',
				message: `on-disk file for "${nsid}" is invalid or has a mismatched document id`,
				hint: `run "lex-cli pull" to restore it, or revert manual edits`,
				location: { file: displayPath, nsid },
			});
			continue;
		}

		const actualCid = await computeLexiconCid(parsed.doc);
		if (actualCid !== entry.cid) {
			drifted = true;
			diagnostics.push({
				severity: 'error',
				code: 'lockfile_cid_mismatch',
				message: `on-disk file for "${nsid}" does not match ${LOCKFILE_FILENAME} (expected ${entry.cid}, got ${actualCid})`,
				hint: `revert manual edits or run "lex-cli pull --update"`,
				location: { file: displayPath, nsid },
			});
			continue;
		}

		unchanged.push(nsid);
		diskDocs.set(nsid, parsed.doc);
	}

	// check for unmanaged JSON files inside dependencies.outdir
	const diskFiles = await listJsonFilesInDir(outdir);
	for (const relPath of diskFiles) {
		if (!expectedFiles.has(relPath)) {
			drifted = true;
			diagnostics.push({
				severity: 'error',
				code: 'lockfile_unmanaged_file',
				message: `unmanaged file "${path.join(depsConfig.outdir, relPath)}" is not tracked in ${LOCKFILE_FILENAME}`,
				hint: depsConfig.clean
					? `remove the file or run "lex-cli pull"`
					: `remove the file, or set "dependencies.clean: true" and run "lex-cli pull"`,
				location: { file: path.join(depsConfig.outdir, relPath) },
			});
		}
	}

	// check config-to-lockfile coverage (offline)
	const sources = depsConfig.sources ?? [];
	const explicitNsidSet = new Set<Nsid>();
	for (const source of sources) {
		if (source.type === 'atproto' && source.mode === 'nsids') {
			for (const nsid of source.nsids) {
				explicitNsidSet.add(nsid);
			}
		}
	}

	const coveredNsids = new Set<Nsid>();

	for (const source of sources) {
		switch (source.type) {
			case 'git': {
				const matched: Array<{ nsid: Nsid; entry: GitLockEntry }> = [];
				for (const nsid of lockNsids) {
					const entry = lockDeps[nsid]!;
					if (matchesGitSource(entry, source)) {
						matched.push({ nsid, entry });
						coveredNsids.add(nsid);
					}
				}

				const positivePatterns = source.pattern.filter((p) => !p.startsWith('!'));
				const missingPattern = positivePatterns.find(
					(pat) => !matched.some(({ entry }) => matchesGlobPatterns(entry.path, [pat])),
				);
				if (matched.length === 0 || missingPattern !== undefined) {
					drifted = true;
					diagnostics.push({
						severity: 'error',
						code: 'lockfile_source_drift',
						message: `git source "${source.remote}" is not fully covered by ${LOCKFILE_FILENAME}`,
						hint: `run "lex-cli pull" to sync dependencies with config`,
						location: { file: LOCKFILE_FILENAME },
					});
				}
				break;
			}
			case 'atproto': {
				if (source.mode === 'nsids') {
					for (const nsid of source.nsids) {
						const entry = lockDeps[nsid];
						if (entry === undefined || entry.type !== 'atproto') {
							drifted = true;
							diagnostics.push({
								severity: 'error',
								code: 'lockfile_missing_entry',
								message: `configured NSID "${nsid}" is missing from ${LOCKFILE_FILENAME}`,
								hint: `run "lex-cli pull" to fetch missing dependencies`,
								location: { file: LOCKFILE_FILENAME, nsid },
							});
						} else {
							coveredNsids.add(nsid);
						}
					}
				} else {
					let matchedCount = 0;
					let matchedAuthorityDid: string | undefined;
					for (const nsid of lockNsids) {
						const entry = lockDeps[nsid]!;
						if (!matchesAuthoritySource(nsid, entry, source, coveredNsids, matchedAuthorityDid)) {
							continue;
						}
						// when authority is a handle (not a DID), lock onto the first unmatched authority DID group
						if (!isAtprotoDid(source.authority) && matchedAuthorityDid === undefined) {
							matchedAuthorityDid = entry.authority;
						}
						if (matchedAuthorityDid !== undefined && entry.authority !== matchedAuthorityDid) {
							continue;
						}
						matchedCount++;
						coveredNsids.add(nsid);
					}
					if (matchedCount === 0) {
						drifted = true;
						diagnostics.push({
							severity: 'error',
							code: 'lockfile_source_drift',
							message: `atproto authority source "${source.authority}" has no matching entries in ${LOCKFILE_FILENAME}`,
							hint: `run "lex-cli pull" to sync dependencies with config`,
							location: { file: LOCKFILE_FILENAME },
						});
					}
				}
				break;
			}
		}
	}

	// offline transitive closure verification when followRefs is enabled
	if (depsConfig.followRefs) {
		const ownedNsids = new Set<Nsid>();
		const seedDocs: LexiconDoc[] = [];

		if (config.lexicons !== undefined) {
			const ownedLoaded = await loadLexiconFiles(config.lexicons, config.root, 'owned');
			diagnostics.push(...ownedLoaded.diagnostics);
			if (hasErrors(ownedLoaded.diagnostics)) {
				return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
			}
			for (const entry of ownedLoaded.lexicons) {
				ownedNsids.add(entry.nsid);
				seedDocs.push(entry.doc);
			}
		}

		for (const rootNsid of coveredNsids) {
			const doc = diskDocs.get(rootNsid);
			if (doc !== undefined) {
				seedDocs.push(doc);
			}
		}

		let externalMappings: ImportMapping[] = [];
		if (config.generate !== undefined) {
			const resolved = await resolveExternalMappings(config.generate, config.root);
			diagnostics.push(...resolved.diagnostics);
			if (hasErrors(resolved.diagnostics)) {
				return { ok: false, exitCode: EXIT_ERROR, diagnostics, result };
			}
			externalMappings = resolved.mappings;
		}

		const queue: Array<{ nsid: Nsid; referencedBy: string }> = [];
		const visited = new Set<Nsid>();

		for (const doc of seedDocs) {
			for (const refNsid of extractExternalNsids(doc)) {
				queue.push({ nsid: refNsid, referencedBy: doc.id });
			}
		}

		while (queue.length > 0 && visited.size < MAX_TRANSITIVE_DEPS) {
			const current = queue.shift()!;
			if (
				ownedNsids.has(current.nsid) ||
				coveredNsids.has(current.nsid) ||
				isExternallyMapped(current.nsid, externalMappings) ||
				visited.has(current.nsid)
			) {
				continue;
			}
			visited.add(current.nsid);

			const entry = lockDeps[current.nsid];
			if (entry === undefined || entry.type !== 'atproto') {
				drifted = true;
				diagnostics.push({
					severity: 'error',
					code: 'lockfile_missing_entry',
					message: `transitive dependency "${current.nsid}" (referenced by ${current.referencedBy}) is missing from ${LOCKFILE_FILENAME}`,
					hint: `run "lex-cli pull" to fetch transitive dependencies`,
					location: { file: LOCKFILE_FILENAME, nsid: current.nsid },
				});
				continue;
			}

			coveredNsids.add(current.nsid);
			const doc = diskDocs.get(current.nsid);
			if (doc !== undefined) {
				for (const refNsid of extractExternalNsids(doc)) {
					queue.push({ nsid: refNsid, referencedBy: doc.id });
				}
			}
		}
	}

	for (const nsid of lockNsids) {
		if (!coveredNsids.has(nsid)) {
			drifted = true;
			diagnostics.push({
				severity: 'error',
				code: 'lockfile_extra_entry',
				message: `locked dependency "${nsid}" is no longer declared in config`,
				hint: `run "lex-cli pull" to remove unused dependencies`,
				location: { file: LOCKFILE_FILENAME, nsid },
			});
		}
	}

	if (drifted) {
		return { ok: false, exitCode: EXIT_DRIFT, diagnostics, result };
	}

	return { ok: true, exitCode: EXIT_OK, diagnostics, result };
};

// #endregion

// #region sync and update modes

/**
 * syncs vendored lexicon dependencies with `lex.lock.json`, updates from upstream (`--update`), or verifies
 * on-disk files offline (`--frozen`)
 *
 * @param options command options
 * @returns structured command outcome with diff summary and diagnostics
 */
export const runPull = async (options: PullOptions = {}): Promise<CommandOutcome<PullResult>> => {
	const diagnostics: Diagnostic[] = [];

	if (options.frozen && options.update) {
		diagnostics.push({
			severity: 'error',
			code: 'invalid_arguments',
			message: `--frozen and --update cannot be used together`,
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const rawPatterns = options.patterns ?? [];
	if (rawPatterns.length > 0 && !options.update) {
		diagnostics.push({
			severity: 'error',
			code: 'invalid_arguments',
			message: `NSID patterns can only be provided with --update`,
			hint: `run "lex-cli pull --update ${rawPatterns.join(' ')}"`,
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	for (const pattern of rawPatterns) {
		if (!isValidLexiconPattern(pattern)) {
			diagnostics.push({
				severity: 'error',
				code: 'invalid_arguments',
				message: `invalid NSID pattern "${pattern}" (must be a valid NSID or end with .*)`,
			});
		}
	}
	if (hasErrors(diagnostics)) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const configLoaded = await loadConfig({
		configPath: options.configPath,
		cwd: options.cwd,
	});
	diagnostics.push(...configLoaded.diagnostics);

	if (configLoaded.config === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const config = configLoaded.config;
	const depsConfig = config.dependencies;
	if (depsConfig === undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'missing_config_section',
			message: `dependencies configuration is missing`,
			hint: `add a "dependencies" section with "outdir" and "sources" to your lex.config`,
			location: { path: 'dependencies' },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const outdir = path.resolve(config.root, depsConfig.outdir);
	const lockfilePath = path.join(config.root, LOCKFILE_FILENAME);

	if (options.frozen) {
		return runPullFrozen(config, outdir, lockfilePath, diagnostics);
	}

	const mode: PullMode = options.update ? 'update' : 'sync';
	const updatePatterns = options.update && rawPatterns.length > 0 ? rawPatterns : undefined;
	const matchedUpdatePatterns = new Set<string>();

	const matchesUpdateFilter = (nsid: Nsid): boolean => {
		if (updatePatterns === undefined) {
			return true;
		}
		let matched = false;
		for (const pattern of updatePatterns) {
			if (matchesLexiconPattern(nsid, pattern)) {
				matchedUpdatePatterns.add(pattern);
				matched = true;
			}
		}
		return matched;
	};

	const lockRead = await readLockfile(config.root);
	diagnostics.push(...lockRead.diagnostics);
	if (lockRead.exists && lockRead.lockfile === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const prevDeps: Record<string, LockEntry> = lockRead.lockfile?.dependencies ?? {};
	const prevNsids = Object.keys(prevDeps).filter(isNsid).toSorted();

	const sources = depsConfig.sources ?? [];
	const explicitNsidSet = new Set<Nsid>();
	for (const source of sources) {
		if (source.type === 'atproto' && source.mode === 'nsids') {
			for (const nsid of source.nsids) {
				explicitNsidSet.add(nsid);
			}
		}
	}

	const handleAuthoritySourceCount = sources.filter(
		(s) => s.type === 'atproto' && s.mode === 'authority' && !isAtprotoDid(s.authority),
	).length;
	const claimedAuthorityNsids = new Set<Nsid>(explicitNsidSet);

	const nextEntries = new Map<Nsid, LockEntry>();
	const docsToWrite = new Map<Nsid, LexiconDoc>();
	const activeDocs = new Map<Nsid, LexiconDoc>();
	const preserved = new Set<Nsid>();

	let atprotoMod: typeof import('../pull-sources/atproto.ts') | undefined;
	let atprotoResolvers: AtprotoPullResolvers | undefined;
	const getAtproto = async (): Promise<{
		mod: typeof import('../pull-sources/atproto.ts');
		resolvers: AtprotoPullResolvers;
	}> => {
		if (atprotoMod === undefined) {
			atprotoMod = await import('../pull-sources/atproto.ts');
			atprotoResolvers = atprotoMod.createAtprotoPullResolvers();
		}
		return { mod: atprotoMod, resolvers: atprotoResolvers! };
	};

	const recordEntry = (nsid: Nsid, entry: LockEntry, sourceDesc: string): boolean => {
		const existing = nextEntries.get(nsid);
		if (existing !== undefined) {
			diagnostics.push({
				severity: 'error',
				code: 'lexicon_duplicate',
				message: `duplicate lexicon "${nsid}" from ${sourceDesc}`,
				location: { nsid },
			});
			return false;
		}
		nextEntries.set(nsid, entry);
		return true;
	};

	// #region process configured root sources
	for (const source of sources) {
		switch (source.type) {
			case 'git': {
				const prevMatched: Array<{ nsid: Nsid; entry: GitLockEntry }> = [];
				for (const nsid of prevNsids) {
					const entry = prevDeps[nsid]!;
					if (matchesGitSource(entry, source)) {
						prevMatched.push({ nsid, entry });
					}
				}

				const diskCache = new Map<Nsid, { doc: LexiconDoc; cid: string } | undefined>();
				let needsRestore = false;
				for (const { nsid, entry } of prevMatched) {
					const disk = await readDiskDoc(outdir, nsid);
					diskCache.set(nsid, disk);
					if (disk === undefined || disk.cid !== entry.cid) {
						needsRestore = true;
					}
				}

				const positivePatterns = source.pattern.filter((p) => !p.startsWith('!'));
				const needsNewFetch =
					prevMatched.length === 0 ||
					positivePatterns.some(
						(pat) => !prevMatched.some(({ entry }) => matchesGlobPatterns(entry.path, [pat])),
					);

				const shouldUpdate =
					Boolean(options.update) &&
					(updatePatterns === undefined ||
						prevMatched.some(({ nsid }) => matchesAnyPattern(nsid, updatePatterns)));

				if (!needsNewFetch && !needsRestore && !shouldUpdate) {
					for (const { nsid, entry } of prevMatched) {
						const { requiredBy: _, ...rootEntry } = entry;
						if (recordEntry(nsid, rootEntry, source.remote)) {
							const disk = diskCache.get(nsid);
							if (disk !== undefined) {
								activeDocs.set(nsid, disk.doc);
							}
						}
					}
					break;
				}

				// when restoring missing files in sync mode, pin to the existing rev if unanimous
				let pinnedRev: string | undefined;
				if (!shouldUpdate && !needsNewFetch && needsRestore && prevMatched.length > 0) {
					const revs = new Set(prevMatched.map((m) => m.entry.rev));
					if (revs.size === 1) {
						pinnedRev = prevMatched[0]!.entry.rev;
					}
				}

				const { pullGitSource } = await import('../pull-sources/git.ts');
				const pulled = await pullGitSource(source, { rev: pinnedRev });
				diagnostics.push(...pulled.diagnostics);

				if (pulled.pulled.size === 0 && hasErrors(pulled.diagnostics)) {
					// outage safety: preserve previously locked entries that still exist on disk
					for (const { nsid, entry } of prevMatched) {
						const disk = diskCache.get(nsid);
						if (disk !== undefined) {
							const { requiredBy: _, ...rootEntry } = entry;
							if (recordEntry(nsid, rootEntry, source.remote)) {
								activeDocs.set(nsid, disk.doc);
								preserved.add(nsid);
							}
						}
					}
					break;
				}

				const prevMap = new Map(prevMatched.map((m) => [m.nsid, m.entry]));

				for (const [nsid, item] of pulled.pulled) {
					const prevEntry = prevMap.get(nsid);
					const prevDisk = diskCache.get(nsid);
					const intactOnDisk =
						prevEntry !== undefined && prevDisk !== undefined && prevDisk.cid === prevEntry.cid;

					if (updatePatterns !== undefined && !matchesUpdateFilter(nsid)) {
						if (intactOnDisk) {
							const { requiredBy: _, ...rootEntry } = prevEntry;
							if (recordEntry(nsid, rootEntry, source.remote)) {
								activeDocs.set(nsid, prevDisk.doc);
							}
						}
						continue;
					}

					const diskDoc = stripLexiconType(item.doc);
					const entryCid = await computeLexiconCid(diskDoc);
					const entry: GitLockEntry = {
						type: 'git',
						remote: source.remote,
						...(source.ref !== undefined ? { ref: source.ref } : undefined),
						rev: pulled.rev ?? prevEntry?.rev ?? 'unknown',
						path: item.location.relativePath,
						cid: entryCid,
					};

					if (recordEntry(nsid, entry, source.remote)) {
						activeDocs.set(nsid, diskDoc);
						if (!intactOnDisk || entryCid !== prevEntry?.cid) {
							docsToWrite.set(nsid, diskDoc);
						}
					}
				}

				// preserve previously locked non-matching entries during selective --update even if removed upstream
				if (updatePatterns !== undefined) {
					for (const { nsid, entry } of prevMatched) {
						if (nextEntries.has(nsid) || matchesUpdateFilter(nsid)) {
							continue;
						}
						const disk = diskCache.get(nsid);
						if (disk !== undefined && disk.cid === entry.cid) {
							const { requiredBy: _, ...rootEntry } = entry;
							if (recordEntry(nsid, rootEntry, source.remote)) {
								activeDocs.set(nsid, disk.doc);
							}
						}
					}
				}

				// if a previously locked file failed validation in upstream, preserve existing disk copy
				if (hasErrors(pulled.diagnostics)) {
					for (const { nsid, entry } of prevMatched) {
						if (!nextEntries.has(nsid)) {
							const disk = diskCache.get(nsid);
							if (disk !== undefined) {
								const { requiredBy: _, ...rootEntry } = entry;
								if (recordEntry(nsid, rootEntry, source.remote)) {
									activeDocs.set(nsid, disk.doc);
									preserved.add(nsid);
								}
							}
						}
					}
				}
				break;
			}

			case 'atproto': {
				if (source.mode === 'nsids') {
					for (const nsid of source.nsids) {
						const prevEntry = prevDeps[nsid];
						const prevAtproto = prevEntry?.type === 'atproto' ? prevEntry : undefined;
						let disk: { doc: LexiconDoc; cid: string } | undefined;
						if (prevAtproto !== undefined) {
							disk = await readDiskDoc(outdir, nsid);
						}
						const intactOnDisk =
							prevAtproto !== undefined && disk !== undefined && disk.cid === prevAtproto.cid;
						const shouldFetch = !intactOnDisk || (Boolean(options.update) && matchesUpdateFilter(nsid));

						if (!shouldFetch && prevAtproto !== undefined && disk !== undefined) {
							const { requiredBy: _, ...rootEntry } = prevAtproto;
							if (recordEntry(nsid, rootEntry, `atproto (${nsid})`)) {
								activeDocs.set(nsid, disk.doc);
							}
							continue;
						}

						const { mod, resolvers } = await getAtproto();
						const fetched = await mod.fetchAtprotoNsid(nsid, resolvers, {
							sourceDescription: `atproto (${nsid})`,
						});
						diagnostics.push(...fetched.diagnostics);

						if (fetched.pulled !== undefined) {
							const diskDoc = stripLexiconType(fetched.pulled.doc);
							const entryCid = await computeLexiconCid(diskDoc);
							const entry: AtprotoLockEntry = {
								type: 'atproto',
								uri: fetched.pulled.uri!,
								authority: fetched.pulled.authority!,
								recordCid: fetched.pulled.recordCid!,
								cid: entryCid,
							};

							if (recordEntry(nsid, entry, fetched.pulled.location.sourceDescription)) {
								activeDocs.set(nsid, diskDoc);
								if (!intactOnDisk || entryCid !== prevAtproto?.cid) {
									docsToWrite.set(nsid, diskDoc);
								}
							}
						} else if (prevAtproto !== undefined && disk !== undefined) {
							// outage safety: preserve existing locked entry and file
							const { requiredBy: _, ...rootEntry } = prevAtproto;
							if (recordEntry(nsid, rootEntry, `atproto (${nsid})`)) {
								activeDocs.set(nsid, disk.doc);
								preserved.add(nsid);
							}
						}
					}
				} else {
					// mode: 'authority'
					let resolvedHandleDid: string | undefined;
					if (isHandle(source.authority) && handleAuthoritySourceCount > 1) {
						// disambiguate multiple handle-based authority sources before matching lockfile entries
						const { resolvers } = await getAtproto();
						try {
							resolvedHandleDid = await resolvers.handleResolver.resolve(source.authority);
						} catch {
							// let discovery report the handle resolution error below
						}
					}

					const prevMatched: Array<{ nsid: Nsid; entry: AtprotoLockEntry }> = [];
					for (const nsid of prevNsids) {
						const entry = prevDeps[nsid]!;
						if (matchesAuthoritySource(nsid, entry, source, claimedAuthorityNsids, resolvedHandleDid)) {
							prevMatched.push({ nsid, entry });
							claimedAuthorityNsids.add(nsid);
						}
					}

					const shouldDiscover =
						prevMatched.length === 0 ||
						(Boolean(options.update) &&
							(updatePatterns === undefined ||
								prevMatched.some(({ nsid }) => matchesAnyPattern(nsid, updatePatterns))));

					if (!shouldDiscover) {
						// sync mode with existing locked entries: keep intact files, only re-fetch missing ones
						for (const { nsid, entry } of prevMatched) {
							const disk = await readDiskDoc(outdir, nsid);
							if (disk !== undefined && disk.cid === entry.cid) {
								const { requiredBy: _, ...rootEntry } = entry;
								if (recordEntry(nsid, rootEntry, `atproto (authority: ${source.authority})`)) {
									activeDocs.set(nsid, disk.doc);
								}
								continue;
							}

							const { mod, resolvers } = await getAtproto();
							const fetched = await mod.fetchAtprotoNsid(nsid, resolvers, {
								expectedAuthority: entry.authority,
								sourceDescription: `atproto (authority: ${entry.authority})`,
							});
							diagnostics.push(...fetched.diagnostics);

							if (fetched.pulled !== undefined) {
								const diskDoc = stripLexiconType(fetched.pulled.doc);
								const entryCid = await computeLexiconCid(diskDoc);
								const nextEntry: AtprotoLockEntry = {
									type: 'atproto',
									uri: fetched.pulled.uri!,
									authority: fetched.pulled.authority!,
									recordCid: fetched.pulled.recordCid!,
									cid: entryCid,
								};
								if (recordEntry(nsid, nextEntry, fetched.pulled.location.sourceDescription)) {
									activeDocs.set(nsid, diskDoc);
									docsToWrite.set(nsid, diskDoc);
								}
							} else if (disk !== undefined) {
								const { requiredBy: _, ...rootEntry } = entry;
								if (recordEntry(nsid, rootEntry, `atproto (authority: ${source.authority})`)) {
									activeDocs.set(nsid, disk.doc);
									preserved.add(nsid);
								}
							}
						}
						break;
					}

					const { mod, resolvers } = await getAtproto();
					const discovered = await mod.discoverAtprotoAuthority(source, resolvers);
					diagnostics.push(...discovered.diagnostics);

					if (discovered.authorityDid === undefined || hasErrors(discovered.diagnostics)) {
						// outage safety on discovery failure: preserve existing entries on disk
						for (const { nsid, entry } of prevMatched) {
							const disk = await readDiskDoc(outdir, nsid);
							if (disk !== undefined) {
								const { requiredBy: _, ...rootEntry } = entry;
								if (recordEntry(nsid, rootEntry, `atproto (authority: ${source.authority})`)) {
									activeDocs.set(nsid, disk.doc);
									preserved.add(nsid);
								}
							}
						}
						break;
					}

					const prevMap = new Map(prevMatched.map((m) => [m.nsid, m.entry]));

					for (const nsid of discovered.nsids) {
						const prevEntry = prevMap.get(nsid);
						let disk: { doc: LexiconDoc; cid: string } | undefined;
						if (prevEntry !== undefined) {
							disk = await readDiskDoc(outdir, nsid);
						}
						const intactOnDisk = prevEntry !== undefined && disk !== undefined && disk.cid === prevEntry.cid;

						if (updatePatterns !== undefined && !matchesUpdateFilter(nsid)) {
							if (intactOnDisk && prevEntry !== undefined && disk !== undefined) {
								const { requiredBy: _, ...rootEntry } = prevEntry;
								if (recordEntry(nsid, rootEntry, `atproto (authority: ${discovered.authorityDid})`)) {
									activeDocs.set(nsid, disk.doc);
								}
							}
							continue;
						}

						const fetched = await mod.fetchAtprotoNsid(nsid, resolvers, {
							expectedAuthority: discovered.authorityDid,
							sourceDescription: `atproto (authority: ${discovered.authorityDid})`,
						});
						diagnostics.push(...fetched.diagnostics);

						if (fetched.pulled !== undefined) {
							const diskDoc = stripLexiconType(fetched.pulled.doc);
							const entryCid = await computeLexiconCid(diskDoc);
							const entry: AtprotoLockEntry = {
								type: 'atproto',
								uri: fetched.pulled.uri!,
								authority: fetched.pulled.authority!,
								recordCid: fetched.pulled.recordCid!,
								cid: entryCid,
							};

							if (recordEntry(nsid, entry, fetched.pulled.location.sourceDescription)) {
								activeDocs.set(nsid, diskDoc);
								if (!intactOnDisk || entryCid !== prevEntry?.cid) {
									docsToWrite.set(nsid, diskDoc);
								}
							}
						} else if (prevEntry !== undefined && disk !== undefined) {
							const { requiredBy: _, ...rootEntry } = prevEntry;
							if (recordEntry(nsid, rootEntry, `atproto (authority: ${discovered.authorityDid})`)) {
								activeDocs.set(nsid, disk.doc);
								preserved.add(nsid);
							}
						}
					}

					// preserve previously locked non-matching entries during selective --update even if removed upstream
					if (updatePatterns !== undefined) {
						for (const { nsid, entry } of prevMatched) {
							if (nextEntries.has(nsid) || matchesUpdateFilter(nsid)) {
								continue;
							}
							const disk = await readDiskDoc(outdir, nsid);
							if (disk !== undefined && disk.cid === entry.cid) {
								const { requiredBy: _, ...rootEntry } = entry;
								if (recordEntry(nsid, rootEntry, `atproto (authority: ${discovered.authorityDid})`)) {
									activeDocs.set(nsid, disk.doc);
								}
							}
						}
					}
				}
				break;
			}
		}
	}
	// #endregion

	// #region opt-in transitive reference walking (dependencies.followRefs: true)
	if (depsConfig.followRefs) {
		const ownedNsids = new Set<Nsid>();
		const seedDocs: LexiconDoc[] = [];

		if (config.lexicons !== undefined) {
			const ownedLoaded = await loadLexiconFiles(config.lexicons, config.root, 'owned');
			diagnostics.push(...ownedLoaded.diagnostics);
			for (const entry of ownedLoaded.lexicons) {
				ownedNsids.add(entry.nsid);
				seedDocs.push(entry.doc);
			}
		}

		for (const doc of activeDocs.values()) {
			seedDocs.push(doc);
		}

		let externalMappings: ImportMapping[] = [];
		if (config.generate !== undefined) {
			const resolved = await resolveExternalMappings(config.generate, config.root);
			diagnostics.push(...resolved.diagnostics);
			if (hasErrors(resolved.diagnostics)) {
				return { ok: false, exitCode: EXIT_ERROR, diagnostics };
			}
			externalMappings = resolved.mappings;
		}

		const rootNsids = new Set<Nsid>(nextEntries.keys());
		const requiredByMap = new Map<Nsid, Set<string>>();
		const transitiveEntries = new Map<Nsid, AtprotoLockEntry>();
		const queue: Array<{ nsid: Nsid; referencedBy: string }> = [];
		const processed = new Set<Nsid>();

		const enqueueRefs = (doc: LexiconDoc): void => {
			for (const refNsid of extractExternalNsids(doc)) {
				if (
					ownedNsids.has(refNsid) ||
					rootNsids.has(refNsid) ||
					isExternallyMapped(refNsid, externalMappings)
				) {
					continue;
				}
				let referrers = requiredByMap.get(refNsid);
				if (referrers === undefined) {
					referrers = new Set<string>();
					requiredByMap.set(refNsid, referrers);
				}
				referrers.add(doc.id);

				if (!processed.has(refNsid)) {
					queue.push({ nsid: refNsid, referencedBy: doc.id });
				}
			}
		};

		for (const doc of seedDocs) {
			enqueueRefs(doc);
		}

		while (queue.length > 0) {
			const current = queue.shift()!;
			if (processed.has(current.nsid)) {
				continue;
			}
			if (processed.size >= MAX_TRANSITIVE_DEPS) {
				diagnostics.push({
					severity: 'error',
					code: 'pull_transitive_limit',
					message: `transitive dependency limit (${MAX_TRANSITIVE_DEPS}) exceeded while resolving "${current.nsid}"`,
					location: { nsid: current.nsid },
				});
				break;
			}
			processed.add(current.nsid);

			const prevEntry = prevDeps[current.nsid];
			const prevAtproto = prevEntry?.type === 'atproto' ? prevEntry : undefined;
			let disk: { doc: LexiconDoc; cid: string } | undefined;
			if (prevAtproto !== undefined) {
				disk = await readDiskDoc(outdir, current.nsid);
			}
			const intactOnDisk = prevAtproto !== undefined && disk !== undefined && disk.cid === prevAtproto.cid;
			const shouldFetch = !intactOnDisk || (Boolean(options.update) && matchesUpdateFilter(current.nsid));

			if (!shouldFetch && prevAtproto !== undefined && disk !== undefined) {
				transitiveEntries.set(current.nsid, { ...prevAtproto });
				enqueueRefs(disk.doc);
				continue;
			}

			const { mod, resolvers } = await getAtproto();
			const fetched = await mod.fetchAtprotoNsid(current.nsid, resolvers, {
				sourceDescription: `atproto (transitive)`,
				referencedBy: current.referencedBy,
			});
			diagnostics.push(...fetched.diagnostics);

			if (fetched.pulled !== undefined) {
				const diskDoc = stripLexiconType(fetched.pulled.doc);
				const entryCid = await computeLexiconCid(diskDoc);
				const entry: AtprotoLockEntry = {
					type: 'atproto',
					uri: fetched.pulled.uri!,
					authority: fetched.pulled.authority!,
					recordCid: fetched.pulled.recordCid!,
					cid: entryCid,
				};
				transitiveEntries.set(current.nsid, entry);
				if (!intactOnDisk || entryCid !== prevAtproto?.cid) {
					docsToWrite.set(current.nsid, diskDoc);
				}
				enqueueRefs(diskDoc);
			} else if (prevAtproto !== undefined && disk !== undefined) {
				// outage safety: preserve previously locked transitive dependency
				transitiveEntries.set(current.nsid, { ...prevAtproto });
				preserved.add(current.nsid);
				enqueueRefs(disk.doc);
			}
		}

		for (const [nsid, entry] of transitiveEntries) {
			const referrers = requiredByMap.get(nsid);
			const requiredBy = referrers ? [...referrers].toSorted() : undefined;
			nextEntries.set(nsid, {
				...entry,
				...(requiredBy !== undefined && requiredBy.length > 0 ? { requiredBy } : undefined),
			});
		}
	}
	// #endregion

	if (updatePatterns !== undefined) {
		for (const pattern of updatePatterns) {
			if (!matchedUpdatePatterns.has(pattern)) {
				diagnostics.push({
					severity: 'warning',
					code: 'pull_pattern_unmatched',
					message: `update pattern "${pattern}" did not match any configured or locked dependency`,
				});
			}
		}
	}

	// #region diff summary and disk writes
	const added: Nsid[] = [];
	const updated: Nsid[] = [];
	const removed: Nsid[] = [];
	const unchanged: Nsid[] = [];

	const sortedNextNsids = [...nextEntries.keys()].toSorted();
	for (const nsid of sortedNextNsids) {
		if (preserved.has(nsid)) {
			continue;
		}
		const prev = prevDeps[nsid];
		if (prev === undefined) {
			added.push(nsid);
		} else if (docsToWrite.has(nsid)) {
			updated.push(nsid);
		} else {
			unchanged.push(nsid);
		}
	}

	for (const nsid of prevNsids) {
		if (!nextEntries.has(nsid)) {
			removed.push(nsid);
		}
	}

	const nextDependencies: Record<string, LockEntry> = Object.fromEntries(
		sortedNextNsids.map((nsid) => [nsid, nextEntries.get(nsid)!]),
	);

	const nextLockfile: LexiconLockfile = {
		version: LOCKFILE_VERSION,
		dependencies: nextDependencies,
	};
	const serializedNextLock = serializeLockfile(nextLockfile);
	let serializedPrevLock: string | undefined;
	if (lockRead.lockfile !== undefined) {
		serializedPrevLock = serializeLockfile(lockRead.lockfile);
	}
	const lockChanged = !lockRead.exists || serializedNextLock !== serializedPrevLock;

	// check if clean needs to remove any unmanaged JSON files
	const expectedFiles = new Set(sortedNextNsids.map(nsidToRelativeOutdirPath));
	const staleFiles: string[] = [];
	if (depsConfig.clean) {
		const diskFiles = await listJsonFilesInDir(outdir);
		for (const relPath of diskFiles) {
			if (!expectedFiles.has(relPath)) {
				staleFiles.push(relPath);
			}
		}
	}

	const shouldPersist =
		nextEntries.size > 0 || removed.length > 0 || staleFiles.length > 0 || !hasErrors(diagnostics);

	if (shouldPersist && (docsToWrite.size > 0 || removed.length > 0 || staleFiles.length > 0 || lockChanged)) {
		let formatter: Formatter | undefined;
		if (docsToWrite.size > 0 || lockChanged) {
			const { createFormatter } = await import('../formatter.ts');
			formatter = await createFormatter(config.formatter, config.root, {
				onWarning: (message, filepath) => {
					diagnostics.push({
						severity: 'warning',
						code: 'formatter_warning',
						message,
						location: { file: path.relative(config.root, filepath) },
					});
				},
			});
		}

		try {
			if (docsToWrite.size > 0) {
				const { canonicalizeArrays, canonicalizeKeys } = await import('../utils/canonicalize.ts');
				await fs.mkdir(outdir, { recursive: true });

				await Promise.all(
					[...docsToWrite.entries()].map(async ([nsid, doc]) => {
						const target = nsidToOutdirPath(outdir, nsid);
						const canonical = canonicalizeKeys(canonicalizeArrays(doc));
						const code = await formatter!.format(JSON.stringify(canonical, null, 2) + '\n', target);
						await fs.mkdir(path.dirname(target), { recursive: true });
						await fs.writeFile(target, code);
					}),
				);
			}

			for (const nsid of removed) {
				const target = nsidToOutdirPath(outdir, nsid);
				await fs.rm(target, { force: true });
				await pruneEmptyDirs(path.dirname(target), outdir);
			}

			for (const relPath of staleFiles) {
				const target = path.join(outdir, relPath);
				await fs.rm(target, { force: true });
				await pruneEmptyDirs(path.dirname(target), outdir);
			}

			if (lockChanged) {
				const formattedLock = await formatter!.format(serializedNextLock, lockfilePath);
				await fs.writeFile(lockfilePath, formattedLock);
			}
		} catch (err) {
			diagnostics.push({
				severity: 'error',
				code: 'write_error',
				message: `failed to write pulled dependencies: ${formatErrorMessage(err)}`,
			});
			return {
				ok: false,
				exitCode: EXIT_ERROR,
				diagnostics,
				result: {
					mode,
					outdir,
					lockfilePath,
					added,
					updated,
					removed,
					unchanged,
					preserved: [...preserved].toSorted(),
				},
			};
		} finally {
			await formatter?.dispose();
		}
	}
	// #endregion

	const failed = hasErrors(diagnostics);
	return {
		ok: !failed,
		exitCode: failed ? EXIT_ERROR : EXIT_OK,
		diagnostics,
		result: {
			mode,
			outdir,
			lockfilePath,
			added,
			updated,
			removed,
			unchanged,
			preserved: [...preserved].toSorted(),
		},
	};
};

// #endregion
