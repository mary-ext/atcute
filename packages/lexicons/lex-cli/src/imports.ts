import * as fs from 'node:fs/promises';
import * as module from 'node:module';
import * as path from 'node:path';

import * as v from 'valibot';

import type { ImportMapping } from './codegen.ts';
import type { GenerateConfig } from './config.ts';
import { type Diagnostic, formatErrorMessage } from './diagnostics.ts';
import { packageJsonSchema } from './lexicon-metadata.ts';
import { matchesLexiconPattern } from './utils/nsid-pattern.ts';
import { valibotIssuesToDiagnostics } from './utils/valibot.ts';

/** result of resolving external import mappings from config */
export interface ResolveExternalMappingsResult {
	/** resolved import mappings combining `generate.imports` and `generate.mappings` */
	mappings: ImportMapping[];
	/** diagnostics collected while resolving packages */
	diagnostics: Diagnostic[];
}

/**
 * resolves `generate.imports` package metadata and merges with manual `generate.mappings`
 *
 * @param generate generate configuration section, if present
 * @param root absolute project root directory for module resolution
 * @returns resolved mappings and any diagnostics encountered
 */
export const resolveExternalMappings = async (
	generate: GenerateConfig | undefined,
	root: string,
): Promise<ResolveExternalMappingsResult> => {
	const mappings: ImportMapping[] = [];
	const diagnostics: Diagnostic[] = [];

	const imports = generate?.imports ?? [];
	if (imports.length > 0) {
		const require = module.createRequire(path.join(root, '__lex_cli__.js'));

		for (const packageName of imports) {
			let entryPath: string;
			try {
				entryPath = require.resolve(packageName);
			} catch (err) {
				diagnostics.push({
					severity: 'error',
					code: 'import_resolve_error',
					message: `failed to resolve package "${packageName}": ${formatErrorMessage(err)}`,
					location: { path: 'generate.imports' },
				});
				continue;
			}

			let packageJson: unknown;
			let readFailed = false;
			let currentDir = path.dirname(entryPath);

			while (true) {
				const candidatePath = path.join(currentDir, 'package.json');
				try {
					const content = await fs.readFile(candidatePath, 'utf8');
					packageJson = JSON.parse(content);
					break;
				} catch (err) {
					const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
					if (code !== 'ENOENT') {
						diagnostics.push({
							severity: 'error',
							code: 'import_resolve_error',
							message: `failed to read package.json for "${packageName}": ${formatErrorMessage(err)}`,
							location: { path: 'generate.imports' },
						});
						readFailed = true;
						break;
					}
				}

				if (currentDir === root) {
					break;
				}

				const parentDir = path.dirname(currentDir);
				if (parentDir === currentDir) {
					break;
				}

				currentDir = parentDir;
			}

			if (readFailed) {
				continue;
			}

			if (!packageJson) {
				diagnostics.push({
					severity: 'error',
					code: 'import_resolve_error',
					message: `failed to locate package.json for "${packageName}"`,
					location: { path: 'generate.imports' },
				});
				continue;
			}

			const parsed = v.safeParse(packageJsonSchema, packageJson);
			if (!parsed.success) {
				diagnostics.push(
					...valibotIssuesToDiagnostics(parsed.issues, {
						code: 'import_invalid_metadata',
						prefix: `invalid atcute:lexicons in "${packageName}"`,
					}),
				);
				continue;
			}

			const lexicons = parsed.output['atcute:lexicons'];
			if (!lexicons?.mappings) {
				continue;
			}

			for (const [pattern, entry] of Object.entries(lexicons.mappings)) {
				const isWildcard = pattern.endsWith('.*');

				mappings.push({
					nsid: [pattern],
					imports: (nsid: string) => {
						if (!matchesLexiconPattern(nsid, pattern)) {
							throw new Error(`NSID ${nsid} does not match pattern ${pattern}`);
						}

						const nsidPrefix = isWildcard ? pattern.slice(0, -2) : pattern;
						const nsidRemainder = isWildcard ? nsid.slice(nsidPrefix.length + 1) : '';

						let expandedPath = entry.path
							.replaceAll('{{nsid}}', nsid.replaceAll('.', '/'))
							.replaceAll('{{nsid_remainder}}', nsidRemainder.replaceAll('.', '/'))
							.replaceAll('{{nsid_prefix}}', nsidPrefix.replaceAll('.', '/'));

						if (expandedPath === '.') {
							expandedPath = packageName;
						} else if (expandedPath.startsWith('./')) {
							expandedPath = `${packageName}/${expandedPath.slice(2)}`;
						}

						return {
							type: entry.type,
							from: expandedPath,
						};
					},
				});
			}
		}
	}

	if (generate?.mappings) {
		mappings.push(...generate.mappings);
	}

	return { mappings, diagnostics };
};

/**
 * checks whether an NSID is covered by any external import mapping
 *
 * @param nsid lexicon NSID to test
 * @param mappings resolved external import mappings
 * @returns true if matched by at least one mapping pattern
 */
export const isExternallyMapped = (nsid: string, mappings: readonly ImportMapping[]): boolean => {
	return mappings.some((mapping) => mapping.nsid.some((pattern) => matchesLexiconPattern(nsid, pattern)));
};
