import type { ImportMapping } from './codegen.ts';
import type {
	AtprotoAuthoritySourceConfig,
	AtprotoNsidsSourceConfig,
	AtprotoSourceConfig,
	DependenciesConfig,
	ExportConfig,
	FormatterConfig,
	GenerateConfig,
	GitSourceConfig,
	LexiconConfig,
	LoadConfigOptions,
	LoadConfigResult,
	ModulesConfig,
	NormalizedConfig,
	SourceConfig,
} from './config.ts';
import {
	type Diagnostic,
	type DiagnosticLocation,
	type DiagnosticSeverity,
	hasErrors,
} from './diagnostics.ts';
import type { LexiconRole, LoadedLexicon } from './lexicon-loader.ts';
import type { LoadProjectOptions, LoadProjectResult, LoadedProject } from './project.ts';

export type {
	AtprotoAuthoritySourceConfig,
	AtprotoNsidsSourceConfig,
	AtprotoSourceConfig,
	DependenciesConfig,
	Diagnostic,
	DiagnosticLocation,
	DiagnosticSeverity,
	ExportConfig,
	FormatterConfig,
	GenerateConfig,
	GitSourceConfig,
	ImportMapping,
	LexiconConfig,
	LexiconRole,
	LoadConfigOptions,
	LoadConfigResult,
	LoadProjectOptions,
	LoadProjectResult,
	LoadedLexicon,
	LoadedProject,
	ModulesConfig,
	NormalizedConfig,
	SourceConfig,
};

export { hasErrors };

/**
 * identity helper providing type checking and editor autocomplete for `lex.config.{ts,js}` files
 *
 * @param config lexicon project configuration
 * @returns the configuration unchanged
 */
export const defineLexiconConfig = (config: LexiconConfig): LexiconConfig => {
	return config;
};

/**
 * searches upward from `startDir` for `lex.config.ts` or `lex.config.js`
 *
 * @param startDir directory to start searching from (defaults to `process.cwd()`)
 * @returns absolute path to the discovered config file, or `undefined` if none found
 */
export const findConfigFile = async (startDir?: string): Promise<string | undefined> => {
	const { findConfigFile: handler } = await import('./config.ts');
	return handler(startDir);
};

/**
 * locates, imports, and validates the lexicon project configuration
 *
 * @param options optional explicit config path and working directory
 * @returns loaded configuration and any diagnostics produced
 */
export const loadConfig = async (options?: LoadConfigOptions): Promise<LoadConfigResult> => {
	const { loadConfig: handler } = await import('./config.ts');
	return handler(options);
};

/**
 * discovers configuration, validates it, loads owned and dependency lexicons, checks for duplicate NSIDs, and
 * resolves external import mappings
 *
 * @param options loading options
 * @returns loaded project (when config is valid) and all collected diagnostics
 */
export const loadProject = async (options?: LoadProjectOptions): Promise<LoadProjectResult> => {
	const { loadProject: handler } = await import('./project.ts');
	return handler(options);
};
