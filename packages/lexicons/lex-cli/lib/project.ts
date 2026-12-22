import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { Nsid } from '@atcute/lexicons/syntax';

import type { ImportMapping } from './codegen.ts';
import { type NormalizedConfig, loadConfig } from './config.ts';
import type { Diagnostic } from './diagnostics.ts';
import { resolveExternalMappings } from './imports.ts';
import { type LoadedLexicon, loadLexiconFiles } from './lexicon-loader.ts';

/** loaded lexicon project combining config, owned/dependency documents, and external mappings */
export interface LoadedProject {
	/** validated and normalized configuration */
	config: NormalizedConfig;
	/** owned lexicon documents from `config.lexicons` */
	owned: LoadedLexicon[];
	/** vendored dependency lexicon documents from `config.dependencies.outdir` */
	dependencies: LoadedLexicon[];
	/** combined NSID index of all loaded documents (owned and dependencies) */
	documents: Map<Nsid, LoadedLexicon>;
	/** resolved external TypeScript import mappings from `config.generate` */
	externalMappings: ImportMapping[];
}

/** options controlling how a project is loaded */
export interface LoadProjectOptions {
	/** explicit path to a config file; skips parent walk-up when provided */
	configPath?: string;
	/** working directory for config discovery and relative path resolution */
	cwd?: string;
	/** whether to load vendored documents from `dependencies.outdir` (defaults to true) */
	includeDependencies?: boolean;
	/** whether to resolve `generate.imports` and `generate.mappings` (defaults to true) */
	includeExternalMappings?: boolean;
}

/** result returned by `loadProject` */
export interface LoadProjectResult {
	/** loaded project when configuration succeeded; may still be accompanied by document diagnostics */
	project?: LoadedProject;
	/** all diagnostics collected across config, lexicons, dependencies, and imports */
	diagnostics: Diagnostic[];
}

/**
 * discovers configuration, validates it, loads owned and dependency lexicons, checks for duplicate NSIDs, and
 * resolves external import mappings
 *
 * @param options loading options
 * @returns loaded project (when config is valid) and all collected diagnostics
 */
export const loadProject = async (options: LoadProjectOptions = {}): Promise<LoadProjectResult> => {
	const configResult = await loadConfig({
		configPath: options.configPath,
		cwd: options.cwd,
	});

	const diagnostics: Diagnostic[] = [...configResult.diagnostics];
	if (configResult.config === undefined) {
		return { diagnostics };
	}

	const config = configResult.config;
	const includeDependencies = options.includeDependencies ?? true;
	const includeExternalMappings = options.includeExternalMappings ?? true;

	let owned: LoadedLexicon[] = [];
	if (config.lexicons !== undefined) {
		const loaded = await loadLexiconFiles(config.lexicons, config.root, 'owned');
		owned = loaded.lexicons;
		diagnostics.push(...loaded.diagnostics);
	}

	let dependencies: LoadedLexicon[] = [];
	if (includeDependencies && config.dependencies !== undefined) {
		const depsDir = path.resolve(config.root, config.dependencies.outdir);
		let exists = false;
		try {
			const stat = await fs.stat(depsDir);
			exists = stat.isDirectory();
		} catch {
			exists = false;
		}

		if (!exists) {
			diagnostics.push({
				severity: 'error',
				code: 'dependencies_outdir_missing',
				message: `dependencies directory not found: "${config.dependencies.outdir}"`,
				hint: `run "lex-cli pull" to fetch configured dependencies`,
				location: { path: 'dependencies.outdir' },
			});
		} else {
			const loaded = await loadLexiconFiles(['**/*.json'], depsDir, 'dependency', {
				pathPrefix: config.dependencies.outdir,
			});
			dependencies = loaded.lexicons;
			diagnostics.push(...loaded.diagnostics);
		}
	}

	const documents = new Map<Nsid, LoadedLexicon>();
	for (const entry of owned) {
		documents.set(entry.nsid, entry);
	}

	const dedupedDependencies: LoadedLexicon[] = [];
	for (const entry of dependencies) {
		const existing = documents.get(entry.nsid);
		if (existing !== undefined) {
			diagnostics.push({
				severity: 'error',
				code: 'lexicon_duplicate',
				message: `duplicate lexicon "${entry.nsid}" appears in both owned lexicons (${existing.filename}) and dependencies (${entry.filename})`,
				location: { file: entry.filename, nsid: entry.nsid },
			});
			continue;
		}

		documents.set(entry.nsid, entry);
		dedupedDependencies.push(entry);
	}

	let externalMappings: ImportMapping[] = [];
	if (includeExternalMappings && config.generate !== undefined) {
		const resolved = await resolveExternalMappings(config.generate, config.root);
		externalMappings = resolved.mappings;
		diagnostics.push(...resolved.diagnostics);
	}

	return {
		project: {
			config,
			owned,
			dependencies: dedupedDependencies,
			documents,
			externalMappings,
		},
		diagnostics,
	};
};
