import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { Nsid } from '@atcute/lexicons/syntax';

import { type CommandOutcome, EXIT_ERROR, EXIT_OK, formatErrorMessage, hasErrors } from '../diagnostics.ts';
import { isExternallyMapped } from '../imports.ts';
import type { LoadedLexicon } from '../lexicon-loader.ts';
import { loadProject } from '../project.ts';
import { validateCrossReferences } from '../validate.ts';

/** options for running TypeScript code generation */
export interface GenerateOptions {
	/** explicit path to `lex.config.{ts,js}` */
	configPath?: string;
	/** working directory for config discovery */
	cwd?: string;
}

/** result payload returned by `runGenerate` */
export interface GenerateResult {
	/** absolute path to the generated output directory */
	outdir: string;
	/** number of TypeScript files written */
	filesWritten: number;
	/** number of lexicon documents passed to codegen */
	lexiconCount: number;
}

/**
 * generates TypeScript types and runtime validators from owned lexicons and dependencies
 *
 * @param options command options
 * @returns structured command outcome with written file summary and diagnostics
 */
export const runGenerate = async (options: GenerateOptions = {}): Promise<CommandOutcome<GenerateResult>> => {
	const { project, diagnostics } = await loadProject({
		configPath: options.configPath,
		cwd: options.cwd,
	});

	if (project === undefined) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const generateConfig = project.config.generate;
	if (generateConfig === undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'missing_config_section',
			message: `generate configuration is missing`,
			hint: `add a "generate" section with an "outdir" to your lex.config`,
			location: { path: 'generate' },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	if (generateConfig.outdir === undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'missing_config_section',
			message: `generate.outdir is required`,
			hint: `set "generate.outdir" in your lex.config`,
			location: { path: 'generate.outdir' },
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	if (project.config.lexicons === undefined && project.config.dependencies === undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'missing_config_section',
			message: `no lexicon sources configured`,
			hint: `configure top-level "lexicons" or "dependencies" in your lex.config`,
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	if (hasErrors(diagnostics)) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	// generate inputs = owned lexicons ∪ dependencies (excluding dependencies covered by external imports/mappings)
	const inputLexicons: LoadedLexicon[] = [
		...project.owned,
		...project.dependencies.filter((dep) => !isExternallyMapped(dep.nsid, project.externalMappings)),
	];

	const outdir = path.resolve(project.config.root, generateConfig.outdir);

	if (inputLexicons.length === 0) {
		diagnostics.push({
			severity: 'warning',
			code: 'no_lexicons_found',
			message: `no lexicons found to generate`,
		});
		return {
			ok: true,
			exitCode: EXIT_OK,
			diagnostics,
			result: {
				outdir,
				filesWritten: 0,
				lexiconCount: 0,
			},
		};
	}

	const inputMap = new Map<Nsid, LoadedLexicon>(inputLexicons.map((l) => [l.nsid, l]));
	const refValidation = validateCrossReferences(inputMap, project.externalMappings, {
		skipDefTypes: ['permission-set', 'space'],
	});
	diagnostics.push(...refValidation.diagnostics);

	if (hasErrors(diagnostics)) {
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const { generateLexiconApi } = await import('../codegen.ts');

	let generatedFiles: Array<{ filename: string; code: string }>;
	try {
		generatedFiles = Array.from(
			generateLexiconApi({
				documents: inputLexicons.map((l) => l.doc),
				mappings: project.externalMappings,
				modules: {
					importSuffix: generateConfig.modules?.importSuffix ?? '.js',
				},
			}),
		);
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: 'codegen_error',
			message: `code generation failed: ${formatErrorMessage(err)}`,
		});
		return { ok: false, exitCode: EXIT_ERROR, diagnostics };
	}

	const { createFormatter } = await import('../formatter.ts');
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
		if (generateConfig.clean) {
			await fs.rm(outdir, { recursive: true, force: true });
		}

		await Promise.all(
			generatedFiles.map(async (file) => {
				const filename = path.join(outdir, file.filename);
				const formatted = await formatter.format(file.code, filename);
				await fs.mkdir(path.dirname(filename), { recursive: true });
				await fs.writeFile(filename, formatted);
			}),
		);
	} catch (err) {
		diagnostics.push({
			severity: 'error',
			code: 'write_error',
			message: `failed to write generated files: ${formatErrorMessage(err)}`,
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
			filesWritten: generatedFiles.length,
			lexiconCount: inputLexicons.length,
		},
	};
};
