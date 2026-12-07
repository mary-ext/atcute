import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { Nsid } from '@atcute/lexicons/syntax';

import { type SourceConfig, loadConfig } from '../config.ts';
import { type CommandOutcome, EXIT_ERROR, EXIT_OK, formatErrorMessage, hasErrors } from '../diagnostics.ts';
import type { PullSourceResult, PulledLexicon, SourceLocation } from '../pull-sources/types.ts';

/** options for pulling configured lexicon dependencies */
export interface PullOptions {
	/** explicit path to `lex.config.{ts,js}` */
	configPath?: string;
	/** working directory for config discovery */
	cwd?: string;
}

/** result payload returned by `runPull` */
export interface PullResult {
	/** absolute path to `dependencies.outdir` */
	outdir: string;
	/** number of lexicon files written */
	filesWritten: number;
}

const pullSource = async (source: SourceConfig): Promise<PullSourceResult> => {
	switch (source.type) {
		case 'git': {
			const { pullGitSource } = await import('../pull-sources/git.ts');
			return pullGitSource(source);
		}
		case 'atproto': {
			const { pullAtprotoSource } = await import('../pull-sources/atproto.ts');
			return pullAtprotoSource(source);
		}
	}
};

/**
 * pulls vendored lexicon dependencies from configured upstream sources into `dependencies.outdir`
 *
 * @param options command options
 * @returns structured command outcome with pull summary and diagnostics
 */
export const runPull = async (options: PullOptions = {}): Promise<CommandOutcome<PullResult>> => {
	const { config, diagnostics } = await loadConfig({
		configPath: options.configPath,
		cwd: options.cwd,
	});

	if (config === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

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
	const seen = new Map<Nsid, SourceLocation>();
	const collected: PulledLexicon[] = [];

	for (const source of depsConfig.sources) {
		const result = await pullSource(source);
		diagnostics.push(...result.diagnostics);

		for (const [nsid, entry] of result.pulled) {
			const existing = seen.get(nsid);
			if (existing !== undefined) {
				diagnostics.push({
					severity: 'error',
					code: 'lexicon_duplicate',
					message: `duplicate lexicon "${nsid}" from ${entry.location.sourceDescription} (already pulled from ${existing.sourceDescription})`,
					location: { file: entry.location.relativePath, nsid },
				});
				continue;
			}

			seen.set(nsid, entry.location);
			collected.push(entry);
		}
	}

	if (hasErrors(diagnostics)) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const [{ createFormatter }, { canonicalizeArrays, canonicalizeKeys }] = await Promise.all([
		import('../formatter.ts'),
		import('../utils/canonicalize.ts'),
	]);

	const formatter = await createFormatter(config.formatter, config.root, {
		onWarning: (message, filepath) => {
			diagnostics.push({
				severity: 'warning',
				code: 'formatter_warning',
				message,
				location: { file: path.relative(config.root, filepath) },
			});
		},
	});

	try {
		if (depsConfig.clean) {
			await fs.rm(outdir, { recursive: true, force: true });
		}

		await fs.mkdir(outdir, { recursive: true });

		await Promise.all(
			collected.map(async (entry) => {
				const nsidPath = entry.nsid.replaceAll('.', '/');
				const target = path.join(outdir, `${nsidPath}.json`);
				const canonical = canonicalizeKeys(canonicalizeArrays(entry.doc));
				const code = await formatter.format(JSON.stringify(canonical, null, 2) + '\n', target);

				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.writeFile(target, code);
			}),
		);
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: 'write_error',
			message: `failed to write pulled lexicons: ${formatErrorMessage(err)}`,
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	} finally {
		await formatter.dispose();
	}

	return {
		ok: true,
		exitCode: EXIT_OK,
		diagnostics,
		result: {
			outdir,
			filesWritten: collected.length,
		},
	};
};
