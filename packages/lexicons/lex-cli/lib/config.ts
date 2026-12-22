import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as url from 'node:url';

import { isAtprotoDid } from '@atcute/identity';
import { type Nsid, isHandle, isNsid } from '@atcute/lexicons/syntax';

import * as v from 'valibot';

import type { ImportMapping } from './codegen.ts';
import { type Diagnostic, formatErrorMessage, hasErrors } from './diagnostics.ts';
import { isValidLexiconPattern } from './utils/nsid-pattern.ts';
import { valibotIssuesToDiagnostics } from './utils/valibot.ts';

// #region types

/** git repository source for pulling vendored lexicon dependencies */
export interface GitSourceConfig {
	/** source kind discriminant */
	type: 'git';
	/** git repository URL or path */
	remote: string;
	/** optional git branch, tag, or commit reference */
	ref?: string;
	/** glob patterns matching lexicon JSON files inside the repository */
	pattern: string[];
}

/** atproto network source fetching an explicit list of NSIDs */
export interface AtprotoNsidsSourceConfig {
	/** source kind discriminant */
	type: 'atproto';
	/** resolution mode discriminant */
	mode: 'nsids';
	/** explicit NSIDs to fetch via DNS authority and PDS proof verification */
	nsids: Nsid[];
}

/** atproto network source discovering schemas published by an authority */
export interface AtprotoAuthoritySourceConfig {
	/** source kind discriminant */
	type: 'atproto';
	/** resolution mode discriminant */
	mode: 'authority';
	/** authority handle or DID */
	authority: string;
	/** optional NSID or `.*` wildcard filters */
	pattern?: string[];
}

/** atproto network dependency source */
export type AtprotoSourceConfig = AtprotoNsidsSourceConfig | AtprotoAuthoritySourceConfig;

/** union of all supported dependency source configurations */
export type SourceConfig = GitSourceConfig | AtprotoSourceConfig;

interface DependenciesConfigBase {
	/** output directory for vendored lexicon JSON files */
	outdir: string;
	/** remove unmanaged files in `outdir` when pulling */
	clean?: boolean;
}

/** configuration for vendored third-party lexicon dependencies */
export type DependenciesConfig =
	| (DependenciesConfigBase & {
			/**
			 * transitively resolve external lexicon references from owned `lexicons` and pulled `sources` over the
			 * AT Protocol network
			 */
			followRefs: true;
			/** optional upstream sources to pull dependencies from */
			sources?: SourceConfig[];
	  })
	| (DependenciesConfigBase & {
			/**
			 * transitively resolve external lexicon references from owned `lexicons` and pulled `sources` over the
			 * AT Protocol network (defaults to `false`)
			 */
			followRefs?: boolean;
			/** upstream sources to pull dependencies from */
			sources: SourceConfig[];
	  });

/** configuration for exporting owned lexicons as canonical JSON */
export interface ExportConfig {
	/** output directory for exported lexicon JSON files */
	outdir: string;
	/** remove existing files in `outdir` before exporting */
	clean?: boolean;
}

/** formatter configuration for generated and exported files */
export type FormatterConfig =
	| { type: 'command'; command: string; concurrency: number; passes: 'auto' | number }
	| { type: 'kempt'; indentWidth?: number; lineWidth?: number; useTabs?: boolean }
	| { type: 'lsp'; command: string; passes: 'auto' | number }
	| { type: 'prettier'; passes: 'auto' | number };

/** module emission options for generated TypeScript files */
export interface ModulesConfig {
	/** file extension appended to relative module imports (defaults to `.js`) */
	importSuffix?: string;
}

/** configuration for TypeScript type and validator code generation */
export interface GenerateConfig {
	/** output directory for generated TypeScript files */
	outdir?: string;
	/** npm packages shipping `atcute:lexicons` import metadata */
	imports?: string[];
	/** manual NSID-to-module import mappings */
	mappings?: ImportMapping[];
	/** module emission options */
	modules?: ModulesConfig;
	/** remove existing files in `outdir` before generating */
	clean?: boolean;
}

/** top-level lexicon project configuration */
export interface LexiconConfig {
	/** glob patterns for lexicon documents authored in this project (JSON or TS builders) */
	lexicons?: string[];
	/** vendored third-party lexicon dependencies */
	dependencies?: DependenciesConfig;
	/** TypeScript code generation settings */
	generate?: GenerateConfig;
	/** canonical JSON export settings for owned lexicons */
	export?: ExportConfig;
	/** formatter used for generated and exported files */
	formatter?: FormatterConfig;
}

/** validated and normalized configuration paired with resolved project paths */
export type NormalizedConfig = LexiconConfig & {
	/** resolved formatter configuration (defaults to kempt) */
	formatter: FormatterConfig;
	/** absolute path to the project root directory */
	root: string;
	/** absolute path to the loaded config file, if loaded from disk */
	configPath?: string;
};

/** options for loading a lexicon project configuration */
export interface LoadConfigOptions {
	/** explicit path to a config file; skips parent walk-up discovery when provided */
	configPath?: string;
	/** starting directory for walk-up discovery and relative `configPath` resolution */
	cwd?: string;
}

/** result of validating or loading configuration */
export interface LoadConfigResult {
	/** normalized configuration when validation succeeded without errors */
	config?: NormalizedConfig;
	/** absolute path to the config file, if located */
	configPath?: string;
	/** diagnostics collected while locating, importing, or validating config */
	diagnostics: Diagnostic[];
}

// #endregion

// #region schemas

const CONFIG_FILENAMES = ['lex.config.ts', 'lex.config.js'] as const;

const nonEmptyString = v.pipe(v.string(), v.nonEmpty(`must not be empty`));

const positiveInteger = v.pipe(
	v.number(),
	v.check((value) => Number.isInteger(value) && value > 0, `must be a positive integer`),
);

const gitSourceConfigSchema = v.looseObject({
	type: v.literal('git'),
	remote: nonEmptyString,
	ref: v.optional(nonEmptyString),
	pattern: v.pipe(v.array(nonEmptyString), v.minLength(1, `must include at least one glob pattern`)),
});

const atprotoNsidsSourceConfigSchema = v.looseObject({
	type: v.literal('atproto'),
	mode: v.literal('nsids'),
	nsids: v.pipe(
		v.array(v.custom<Nsid>(isNsid, `must be valid nsid`)),
		v.minLength(1, `must include at least one nsid`),
	),
});

const atprotoAuthoritySourceConfigSchema = v.looseObject({
	type: v.literal('atproto'),
	mode: v.literal('authority'),
	authority: v.pipe(
		v.string(),
		v.check((value) => isHandle(value) || isAtprotoDid(value), `must be a valid at-identifier`),
	),
	pattern: v.optional(
		v.array(
			v.pipe(v.string(), v.check(isValidLexiconPattern, `must be valid nsid or pattern ending with .*`)),
		),
	),
});

const atprotoSourceConfigSchema = v.union([
	atprotoNsidsSourceConfigSchema,
	atprotoAuthoritySourceConfigSchema,
]);

const sourceConfigSchema = v.union([gitSourceConfigSchema, atprotoSourceConfigSchema]);

const dependenciesConfigSchema: v.GenericSchema<unknown, DependenciesConfig> = v.intersect([
	v.looseObject({
		outdir: nonEmptyString,
		clean: v.optional(v.boolean()),
		followRefs: v.optional(v.boolean()),
		sources: v.optional(v.array(sourceConfigSchema)),
	}),
	v.union(
		[
			v.looseObject({ followRefs: v.literal(true) }),
			v.looseObject({
				sources: v.pipe(v.array(v.unknown()), v.minLength(1, `must include at least one source`)),
			}),
		],
		`must include at least one source or set followRefs: true`,
	),
]);

const exportConfigSchema = v.looseObject({
	outdir: nonEmptyString,
	clean: v.optional(v.boolean()),
});

// some formatters are not idempotent; running them once can leave output that a second run would
// still change. `passes` lets a config compensate: a fixed count, or `'auto'` to repeat until the
// output stabilizes.
const formatterPassesSchema = v.optional(
	v.union([
		v.literal('auto'),
		v.pipe(
			v.number(),
			v.check((value) => Number.isInteger(value) && value > 0, `must be a positive integer or "auto"`),
		),
	]),
	1,
);

const formatterConfigSchema = v.union([
	v.looseObject({
		type: v.literal('command'),
		command: nonEmptyString,
		concurrency: v.optional(positiveInteger, () => 1),
		passes: formatterPassesSchema,
	}),
	v.looseObject({
		type: v.literal('kempt'),
		indentWidth: v.optional(positiveInteger),
		lineWidth: v.optional(positiveInteger),
		useTabs: v.optional(v.boolean()),
	}),
	v.looseObject({
		type: v.literal('lsp'),
		command: nonEmptyString,
		passes: formatterPassesSchema,
	}),
	v.looseObject({ type: v.literal('prettier'), passes: formatterPassesSchema }),
]);

const mappingImports = v.pipe(
	v.unknown(),
	v.rawTransform<unknown, ImportMapping['imports']>(({ dataset, addIssue, NEVER }) => {
		const value = dataset.value;
		if (typeof value === 'string') {
			if (value.length === 0) {
				addIssue({ message: 'imports must not be empty' });
				return NEVER;
			}
			return value;
		}
		if (typeof value === 'function') {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- function signature can't be checked at runtime
			return value as ImportMapping['imports'];
		}
		addIssue({ message: 'imports must be a string or function' });
		return NEVER;
	}),
);

const importMappingSchema = v.looseObject({
	nsid: v.pipe(
		v.array(
			v.pipe(
				v.string(),
				v.check(isValidLexiconPattern, `invalid NSID pattern (must be valid NSID or end with .*)`),
			),
		),
		v.minLength(1, `nsid requires at least one pattern`),
	),
	imports: mappingImports,
});

const modulesConfigSchema = v.looseObject({
	importSuffix: v.optional(nonEmptyString),
});

const generateConfigSchema = v.looseObject({
	outdir: v.optional(nonEmptyString),
	imports: v.optional(v.array(nonEmptyString)),
	mappings: v.optional(v.array(importMappingSchema)),
	modules: v.optional(modulesConfigSchema),
	clean: v.optional(v.boolean()),
});

// `lexiconConfigSchema` is wide and deep enough that valibot's inferred output bottoms out at
// `{}` for its nested fields. annotating it against an explicit interface forces tsc to use the
// declared shape; inner schemas infer cleanly without help. the interfaces also strip the
// `{ [key: string]: unknown }` index signature that `looseObject` would otherwise expose.
/** valibot schema validating the 4.0 lexicon project configuration */
export const lexiconConfigSchema: v.GenericSchema<
	unknown,
	Omit<NormalizedConfig, 'root' | 'configPath'>
> = v.looseObject({
	lexicons: v.optional(
		v.pipe(v.array(nonEmptyString), v.minLength(1, `must include at least one glob pattern`)),
	),
	dependencies: v.optional(dependenciesConfigSchema),
	generate: v.optional(generateConfigSchema),
	export: v.optional(exportConfigSchema),
	formatter: v.optional(formatterConfigSchema, (): FormatterConfig => ({ type: 'kempt' })),
});

// #endregion

// #region validation helpers

const isRecord = (value: unknown): value is Record<string, unknown> => {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const detectLegacyConfigFields = (rawConfig: unknown, file?: string): Diagnostic[] => {
	if (!isRecord(rawConfig)) {
		return [];
	}

	const diagnostics: Diagnostic[] = [];

	if ('pull' in rawConfig && rawConfig.pull !== undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'config_legacy_field',
			message: `legacy "pull" option is no longer supported in 4.0`,
			hint: `rename "pull" to "dependencies"`,
			location: { ...(file !== undefined ? { file } : undefined), path: 'pull' },
		});
	}

	if (
		isRecord(rawConfig.generate) &&
		'files' in rawConfig.generate &&
		rawConfig.generate.files !== undefined
	) {
		diagnostics.push({
			severity: 'error',
			code: 'config_legacy_field',
			message: `legacy "generate.files" option is no longer supported in 4.0`,
			hint: `move authored lexicon globs to top-level "lexicons", or remove "generate.files" if lexicons are pulled via "dependencies"`,
			location: { ...(file !== undefined ? { file } : undefined), path: 'generate.files' },
		});
	}

	if (isRecord(rawConfig.export) && 'files' in rawConfig.export && rawConfig.export.files !== undefined) {
		diagnostics.push({
			severity: 'error',
			code: 'config_legacy_field',
			message: `legacy "export.files" option is no longer supported in 4.0`,
			hint: `move authored lexicon globs to top-level "lexicons"; "export" always uses "lexicons"`,
			location: { ...(file !== undefined ? { file } : undefined), path: 'export.files' },
		});
	}

	return diagnostics;
};

const isInsideOrEqual = (parentDir: string, candidateDir: string): boolean => {
	const rel = path.relative(parentDir, candidateDir);
	if (rel === '') {
		return true;
	}
	return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

const directoriesOverlap = (dirA: string, dirB: string): boolean => {
	return isInsideOrEqual(dirA, dirB) || isInsideOrEqual(dirB, dirA);
};

const checkOutputOverlaps = (
	config: Omit<NormalizedConfig, 'root' | 'configPath'>,
	root: string,
	file?: string,
): Diagnostic[] => {
	const diagnostics: Diagnostic[] = [];

	const exportOutdir = config.export ? path.resolve(root, config.export.outdir) : undefined;
	const depsOutdir = config.dependencies ? path.resolve(root, config.dependencies.outdir) : undefined;
	const generateOutdir = config.generate?.outdir ? path.resolve(root, config.generate.outdir) : undefined;

	if (
		exportOutdir !== undefined &&
		depsOutdir !== undefined &&
		directoriesOverlap(exportOutdir, depsOutdir)
	) {
		diagnostics.push({
			severity: 'error',
			code: 'config_outdir_overlap',
			message: `export.outdir ("${config.export!.outdir}") and dependencies.outdir ("${config.dependencies!.outdir}") must not overlap`,
			hint: `use separate directories for exported owned lexicons and vendored dependencies`,
			location: { ...(file !== undefined ? { file } : undefined), path: 'export.outdir' },
		});
	}

	if (
		generateOutdir !== undefined &&
		depsOutdir !== undefined &&
		directoriesOverlap(generateOutdir, depsOutdir)
	) {
		diagnostics.push({
			severity: 'error',
			code: 'config_outdir_overlap',
			message: `generate.outdir ("${config.generate!.outdir}") and dependencies.outdir ("${config.dependencies!.outdir}") must not overlap`,
			hint: `use separate directories for generated TypeScript code and vendored dependencies`,
			location: { ...(file !== undefined ? { file } : undefined), path: 'generate.outdir' },
		});
	}

	if (
		generateOutdir !== undefined &&
		exportOutdir !== undefined &&
		directoriesOverlap(generateOutdir, exportOutdir)
	) {
		diagnostics.push({
			severity: 'error',
			code: 'config_outdir_overlap',
			message: `generate.outdir ("${config.generate!.outdir}") and export.outdir ("${config.export!.outdir}") must not overlap`,
			hint: `use separate directories for generated TypeScript code and exported JSON lexicons`,
			location: { ...(file !== undefined ? { file } : undefined), path: 'generate.outdir' },
		});
	}

	return diagnostics;
};

// #endregion

// #region public api

/**
 * validates a raw configuration value against the 4.0 schema, checking for legacy 3.x fields and overlapping
 * output directories
 *
 * @param rawConfig raw configuration object
 * @param options root directory and optional config filename for diagnostics
 * @returns normalized configuration and any diagnostics found
 */
export const validateConfig = (
	rawConfig: unknown,
	options: { root: string; configPath?: string },
): LoadConfigResult => {
	let file: string | undefined;
	if (options.configPath !== undefined) {
		file = path.relative(options.root, options.configPath) || options.configPath;
	}
	const diagnostics: Diagnostic[] = [];

	if (!isRecord(rawConfig)) {
		diagnostics.push({
			severity: 'error',
			code: 'config_invalid',
			message: `invalid config: expected default export to be a configuration object`,
			...(file !== undefined ? { location: { file } } : undefined),
		});
		return { configPath: options.configPath, diagnostics };
	}

	diagnostics.push(...detectLegacyConfigFields(rawConfig, file));

	const parsed = v.safeParse(lexiconConfigSchema, rawConfig);
	if (!parsed.success) {
		diagnostics.push(
			...valibotIssuesToDiagnostics(parsed.issues, {
				code: 'config_invalid',
				prefix: `invalid config`,
				file,
			}),
		);
		return { configPath: options.configPath, diagnostics };
	}

	diagnostics.push(...checkOutputOverlaps(parsed.output, options.root, file));

	if (hasErrors(diagnostics)) {
		return { configPath: options.configPath, diagnostics };
	}

	return {
		config: {
			...parsed.output,
			root: options.root,
			...(options.configPath !== undefined ? { configPath: options.configPath } : undefined),
		},
		configPath: options.configPath,
		diagnostics,
	};
};

/**
 * searches upward from `startDir` for `lex.config.ts` or `lex.config.js`
 *
 * @param startDir directory to start searching from (defaults to `process.cwd()`)
 * @returns absolute path to the discovered config file, or `undefined` if none found
 */
export const findConfigFile = async (startDir: string = process.cwd()): Promise<string | undefined> => {
	let current = path.resolve(startDir);

	while (true) {
		for (const candidate of CONFIG_FILENAMES) {
			const candidatePath = path.join(current, candidate);
			try {
				const stat = await fs.stat(candidatePath);
				if (stat.isFile()) {
					return candidatePath;
				}
			} catch {
				// file doesn't exist, try next candidate
			}
		}

		const parent = path.dirname(current);
		if (parent === current) {
			return undefined;
		}
		current = parent;
	}
};

/**
 * locates, imports, and validates the lexicon project configuration
 *
 * @param options optional explicit config path and working directory
 * @returns loaded configuration and any diagnostics produced
 */
export const loadConfig = async (options: LoadConfigOptions = {}): Promise<LoadConfigResult> => {
	const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
	let configFilename: string | undefined;

	if (options.configPath !== undefined) {
		configFilename = path.resolve(cwd, options.configPath);
		try {
			const stat = await fs.stat(configFilename);
			if (!stat.isFile()) {
				return {
					configPath: configFilename,
					diagnostics: [
						{
							severity: 'error',
							code: 'config_not_found',
							message: `config path is not a file: "${options.configPath}"`,
							location: { file: options.configPath },
						},
					],
				};
			}
		} catch {
			return {
				configPath: configFilename,
				diagnostics: [
					{
						severity: 'error',
						code: 'config_not_found',
						message: `config file not found: "${options.configPath}"`,
						location: { file: options.configPath },
					},
				],
			};
		}
	} else {
		configFilename = await findConfigFile(cwd);
		if (configFilename === undefined) {
			return {
				diagnostics: [
					{
						severity: 'error',
						code: 'config_not_found',
						message: `config file not found (searched upward from "${cwd}" for ${CONFIG_FILENAMES.join(', ')})`,
						hint: `create a lex.config.ts or lex.config.js file, or pass --config <path>`,
					},
				],
			};
		}
	}

	const configDirname = path.dirname(configFilename);

	let rawConfig: unknown;
	try {
		const stat = await fs.stat(configFilename);
		const configURL = url.pathToFileURL(configFilename);
		// bust Node's ESM module cache when the config file changes on disk within the same process
		configURL.searchParams.set('t', `${stat.mtimeMs}-${stat.size}`);
		const configMod: { default?: unknown } = await import(configURL.href);
		rawConfig = configMod.default;
	} catch (err) {
		return {
			configPath: configFilename,
			diagnostics: [
				{
					severity: 'error',
					code: 'config_import_error',
					message: `failed to import config: ${formatErrorMessage(err)}`,
					location: { file: path.basename(configFilename) },
				},
			],
		};
	}

	return validateConfig(rawConfig, { root: configDirname, configPath: configFilename });
};

// #endregion
