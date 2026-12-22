import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { type CommandOutcome, EXIT_ERROR, EXIT_OK, formatErrorMessage, hasErrors } from '../diagnostics.ts';
import { loadProject } from '../project.ts';

/** options for exporting owned lexicons as canonical JSON */
export interface ExportOptions {
	/** explicit path to `lex.config.{ts,js}` */
	configPath?: string;
	/** working directory for config discovery */
	cwd?: string;
}

/** result payload returned by `runExport` */
export interface ExportResult {
	/** absolute path to the export output directory */
	outdir: string;
	/** number of lexicon JSON files written */
	filesWritten: number;
}

/**
 * exports owned lexicons (`config.lexicons`) as canonicalized JSON files into `export.outdir`. vendored
 * dependencies are never exported.
 *
 * @param options command options
 * @returns structured command outcome with export summary and diagnostics
 */
export const runExport = async (options: ExportOptions = {}): Promise<CommandOutcome<ExportResult>> => {
	const { project, diagnostics } = await loadProject({
		configPath: options.configPath,
		cwd: options.cwd,
		includeDependencies: false,
		includeExternalMappings: false,
	});

	if (project === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const exportConfig = project.config.export;
	if (exportConfig === undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'missing_config_section',
			message: `export configuration is missing`,
			hint: `add an "export" section with an "outdir" to your lex.config`,
			location: { path: 'export' },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	if (project.config.lexicons === undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'missing_config_section',
			message: `no owned lexicons configured for export`,
			hint: `configure top-level "lexicons" globs in your lex.config`,
			location: { path: 'lexicons' },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	if (hasErrors(diagnostics)) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const outdir = path.resolve(project.config.root, exportConfig.outdir);

	if (project.owned.length === 0) {
		diagnostics.push({
			severity: 'warning',
			code: 'no_lexicons_found',
			message: `no owned lexicons matched configured globs`,
		});
		return {
			ok: true,
			exitCode: EXIT_OK,
			diagnostics,
			result: { outdir, filesWritten: 0 },
		};
	}

	const [{ createFormatter }, { canonicalizeArrays, canonicalizeKeys, stripLexiconType }] = await Promise.all(
		[import('../formatter.ts'), import('../utils/canonicalize.ts')],
	);

	const formatter = await createFormatter(project.config.formatter, project.config.root, {
		onWarning: (message, filepath) => {
			diagnostics.push({
				severity: 'warning',
				code: 'formatter_warning',
				message,
				location: { file: path.relative(project.config.root, filepath) },
			});
		},
	});

	try {
		if (exportConfig.clean) {
			await fs.rm(outdir, { recursive: true, force: true });
		}

		await fs.mkdir(outdir, { recursive: true });

		await Promise.all(
			project.owned.map(async ({ nsid, doc }) => {
				const nsidPath = nsid.replaceAll('.', '/');
				const target = path.join(outdir, `${nsidPath}.json`);
				const canonical = canonicalizeKeys(canonicalizeArrays(stripLexiconType(doc)));
				const code = await formatter.format(JSON.stringify(canonical, null, 2) + '\n', target);

				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.writeFile(target, code);
			}),
		);
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: 'write_error',
			message: `failed to write exported lexicons: ${formatErrorMessage(err)}`,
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
			filesWritten: project.owned.length,
		},
	};
};
