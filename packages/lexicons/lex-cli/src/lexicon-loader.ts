import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';

import { type LexiconDoc, lexiconDoc, refineLexiconDoc } from '@atcute/lexicon-doc';
import type { LexDocumentBuilder } from '@atcute/lexicon-doc/builder';
import type { Nsid } from '@atcute/lexicons/syntax';

import * as v from 'valibot';

import { type Diagnostic, formatErrorMessage } from './diagnostics.ts';
import { valibotIssuesToDiagnostics } from './utils/valibot.ts';

/** ownership role of a lexicon document within a project */
export type LexiconRole = 'owned' | 'dependency';

/** loaded and validated lexicon document with its source metadata */
export interface LoadedLexicon {
	/** whether this lexicon is owned by the project or vendored as a dependency */
	role: LexiconRole;
	/** lexicon document NSID */
	nsid: Nsid;
	/** parsed and validated lexicon document */
	doc: LexiconDoc;
	/** file path relative to the project root */
	filename: string;
}

/** result of loading lexicon files */
export interface LoadLexiconsResult {
	/** successfully loaded and validated lexicon documents */
	lexicons: LoadedLexicon[];
	/** all diagnostics collected while reading, parsing, building, or linting */
	diagnostics: Diagnostic[];
}

/** file extensions recognized as JS/TS module files */
const MODULE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts']);

const isModuleFile = (filename: string): boolean => {
	return MODULE_EXTENSIONS.has(path.extname(filename));
};

const isLexDocumentBuilder = (value: unknown): value is LexDocumentBuilder => {
	return (
		typeof value === 'object' &&
		value !== null &&
		'id' in value &&
		typeof value.id === 'string' &&
		'defs' in value &&
		typeof value.defs === 'object' &&
		value.defs !== null
	);
};

/**
 * parses, validates, and refines a JSON string into a lexicon document
 *
 * @param source raw JSON text
 * @param file display path used in diagnostic locations
 * @returns parsed lexicon document (when valid) and collected diagnostics
 */
export const parseLexiconJson = (
	source: string,
	file: string,
): { doc?: LexiconDoc; diagnostics: Diagnostic[] } => {
	let json: unknown;
	try {
		json = JSON.parse(source);
	} catch (err) {
		return {
			diagnostics: [
				{
					severity: 'error',
					code: 'lexicon_json_error',
					message: `json parse error: ${formatErrorMessage(err)}`,
					location: { file },
				},
			],
		};
	}

	const parsed = v.safeParse(lexiconDoc, json);
	if (!parsed.success) {
		return {
			diagnostics: valibotIssuesToDiagnostics(parsed.issues, {
				code: 'lexicon_schema_invalid',
				prefix: `schema validation failed`,
				file,
			}),
		};
	}

	const doc = parsed.output;
	const lintIssues = refineLexiconDoc(doc, true);
	if (lintIssues.length > 0) {
		return {
			diagnostics: lintIssues.map((issue) => ({
				severity: 'error',
				code: 'lexicon_lint_error',
				message: issue.message,
				location: {
					file,
					nsid: doc.id,
					...(issue.path.length > 0 ? { path: issue.path.join('.') } : undefined),
				},
			})),
		};
	}

	return { doc, diagnostics: [] };
};

const loadJsonFile = async (
	absolutePath: string,
	relativePath: string,
): Promise<{ doc?: LexiconDoc; diagnostics: Diagnostic[] }> => {
	let source: string;
	try {
		source = await fs.readFile(absolutePath, 'utf8');
	} catch (err) {
		return {
			diagnostics: [
				{
					severity: 'error',
					code: 'lexicon_read_error',
					message: `file read error: ${formatErrorMessage(err)}`,
					location: { file: relativePath },
				},
			],
		};
	}

	return parseLexiconJson(source, relativePath);
};

const loadModuleBuilder = async (
	absolutePath: string,
	relativePath: string,
): Promise<{ builder?: LexDocumentBuilder; diagnostics: Diagnostic[] }> => {
	let mod: { default?: unknown };
	try {
		const stat = await fs.stat(absolutePath);
		const fileUrl = url.pathToFileURL(absolutePath);
		// bust Node's ESM module cache when a builder module changes on disk within the same process
		fileUrl.searchParams.set('t', `${stat.mtimeMs}-${stat.size}`);
		mod = await import(fileUrl.href);
	} catch (err) {
		return {
			diagnostics: [
				{
					severity: 'error',
					code: 'lexicon_module_error',
					message: `failed to import module: ${formatErrorMessage(err)}`,
					location: { file: relativePath },
				},
			],
		};
	}

	const defaultExport = mod.default;
	if (!isLexDocumentBuilder(defaultExport)) {
		return {
			diagnostics: [
				{
					severity: 'error',
					code: 'lexicon_module_error',
					message: `module default export is not a valid LexDocumentBuilder`,
					hint: `export a LexDocumentBuilder (object with "id" and "defs") as the default export`,
					location: { file: relativePath },
				},
			],
		};
	}

	return { builder: defaultExport, diagnostics: [] };
};

/**
 * loads and validates lexicon documents matching the given glob patterns without aborting on errors
 *
 * @param patterns glob patterns relative to `root`
 * @param root absolute directory to resolve globs against
 * @param role ownership role assigned to loaded documents
 * @param options optional display path prefix when `root` differs from the project root
 * @returns loaded lexicon documents and all diagnostics collected
 */
export const loadLexiconFiles = async (
	patterns: string[],
	root: string,
	role: LexiconRole,
	options: { pathPrefix?: string } = {},
): Promise<LoadLexiconsResult> => {
	const lexicons: LoadedLexicon[] = [];
	const diagnostics: Diagnostic[] = [];
	const seen = new Map<string, string>();

	const matchedSet = new Set<string>();
	for await (const filename of fs.glob(patterns, { cwd: root })) {
		if (matchedSet.has(filename)) {
			continue;
		}
		const absolutePath = path.join(root, filename);
		try {
			const stat = await fs.stat(absolutePath);
			if (!stat.isFile()) {
				continue;
			}
		} catch {
			continue;
		}
		matchedSet.add(filename);
	}

	// sort matched files so diagnostics and outputs are deterministic across filesystems
	const matchedFiles = [...matchedSet].toSorted();

	const jsonDocs: Array<{ doc: LexiconDoc; filename: string }> = [];
	const moduleBuilders: Array<{ builder: LexDocumentBuilder; filename: string }> = [];

	for (const filename of matchedFiles) {
		const absolutePath = path.join(root, filename);
		const displayPath = options.pathPrefix ? path.join(options.pathPrefix, filename) : filename;

		if (role === 'owned' && isModuleFile(filename)) {
			const loaded = await loadModuleBuilder(absolutePath, displayPath);
			diagnostics.push(...loaded.diagnostics);
			if (loaded.builder !== undefined) {
				moduleBuilders.push({ builder: loaded.builder, filename: displayPath });
			}
		} else {
			const loaded = await loadJsonFile(absolutePath, displayPath);
			diagnostics.push(...loaded.diagnostics);
			if (loaded.doc !== undefined) {
				jsonDocs.push({ doc: loaded.doc, filename: displayPath });
			}
		}
	}

	for (const { doc, filename } of jsonDocs) {
		const existing = seen.get(doc.id);
		if (existing !== undefined) {
			diagnostics.push({
				severity: 'error',
				code: 'lexicon_duplicate',
				message: `duplicate lexicon "${doc.id}" (already defined in ${existing})`,
				location: { file: filename, nsid: doc.id },
			});
			continue;
		}

		seen.set(doc.id, filename);
		lexicons.push({ role, nsid: doc.id, doc, filename });
	}

	if (moduleBuilders.length > 0) {
		const validBuilders: Array<{ builder: LexDocumentBuilder; filename: string }> = [];

		for (const entry of moduleBuilders) {
			const existing = seen.get(entry.builder.id);
			if (existing !== undefined) {
				diagnostics.push({
					severity: 'error',
					code: 'lexicon_duplicate',
					message: `duplicate lexicon "${entry.builder.id}" (already defined in ${existing})`,
					location: { file: entry.filename, nsid: entry.builder.id },
				});
				continue;
			}

			seen.set(entry.builder.id, entry.filename);
			validBuilders.push(entry);
		}

		if (validBuilders.length > 0) {
			const { build } = await import('@atcute/lexicon-doc/builder');

			let built: Record<string, LexiconDoc>;
			try {
				built = build({ documents: validBuilders.map((m) => m.builder) });
			} catch (err) {
				diagnostics.push({
					severity: 'error',
					code: 'lexicon_build_error',
					message: `failed to build module lexicons: ${formatErrorMessage(err)}`,
				});
				return { lexicons, diagnostics };
			}

			for (const { builder, filename } of validBuilders) {
				const doc = built[builder.id];
				if (doc === undefined) {
					continue;
				}

				const lintIssues = refineLexiconDoc(doc, true);
				if (lintIssues.length > 0) {
					for (const issue of lintIssues) {
						diagnostics.push({
							severity: 'error',
							code: 'lexicon_lint_error',
							message: issue.message,
							location: {
								file: filename,
								nsid: doc.id,
								...(issue.path.length > 0 ? { path: issue.path.join('.') } : undefined),
							},
						});
					}
					continue;
				}

				lexicons.push({ role, nsid: doc.id, doc, filename });
			}
		}
	}

	return { lexicons, diagnostics };
};
