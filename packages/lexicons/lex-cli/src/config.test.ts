import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { createProject } from './_test-util/project.ts';
import {
	type AtprotoNsidsSourceConfig,
	type DependenciesConfig,
	type GitSourceConfig,
	findConfigFile,
	loadConfig,
	validateConfig,
} from './config.ts';

const GIT_SOURCE: GitSourceConfig = {
	type: 'git',
	remote: 'https://example.com/r.git',
	pattern: ['**/*.json'],
};
const NSID_SOURCE: AtprotoNsidsSourceConfig = { type: 'atproto', mode: 'nsids', nsids: ['com.example.foo'] };

describe('validateConfig', () => {
	it('accepts a valid 4.0 config and applies default kempt formatter', () => {
		const result = validateConfig(
			{
				lexicons: ['lexicons-src/**/*.ts'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [
						{
							type: 'git',
							remote: 'https://example.com/repo.git',
							pattern: ['lexicons/**/*.json'],
						},
					],
				},
				generate: {
					outdir: 'src/lexicons/',
					imports: ['@atcute/atproto'],
				},
				export: {
					outdir: 'lexicons/',
					clean: true,
				},
			},
			{ root: '/tmp/project', configPath: '/tmp/project/lex.config.ts' },
		);

		expect(result.diagnostics).toEqual([]);
		expect(result.config?.formatter).toEqual({ type: 'kempt' });
		expect(result.config?.root).toBe('/tmp/project');
	});

	it('reports all legacy 3.x fields with migration hints at once', () => {
		const result = validateConfig(
			{
				pull: {
					outdir: 'lexicons/',
					sources: [{ type: 'git', remote: 'https://example.com/repo.git', pattern: ['**/*.json'] }],
				},
				generate: {
					outdir: 'src/lexicons/',
					files: ['lexicons/**/*.json'],
				},
				export: {
					outdir: 'exported/',
					files: ['lexicons/**/*.json'],
				},
			},
			{ root: '/tmp/project', configPath: '/tmp/project/lex.config.js' },
		);

		expect(result.config).toBeUndefined();
		const legacy = result.diagnostics.filter((d) => d.code === 'config_legacy_field');
		expect(legacy.map((d) => d.location?.path)).toEqual(['pull', 'generate.files', 'export.files']);
		for (const d of legacy) {
			expect(d.hint).toBeTruthy();
		}
	});

	it.each([
		['the same directory', 'lexicons/', 'lexicons'],
		['nested directories', 'lexicons/vendor/', 'lexicons/'],
	])('rejects %s for dependencies.outdir and export.outdir', (_name, dependencies, exported) => {
		const result = validateConfig(
			{ dependencies: { outdir: dependencies, sources: [GIT_SOURCE] }, export: { outdir: exported } },
			{ root: '/tmp/project' },
		);

		expect(result.config).toBeUndefined();
		expect(result.diagnostics.some((d) => d.code === 'config_outdir_overlap')).toBe(true);
	});

	it('allows non-overlapping sibling directories sharing a name prefix', () => {
		const result = validateConfig(
			{
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [GIT_SOURCE],
				},
				export: { outdir: 'lexicons/' },
				generate: { outdir: 'src/lexicons/' },
			},
			{ root: '/tmp/project' },
		);

		expect(result.diagnostics).toEqual([]);
		expect(result.config).toBeDefined();
	});

	it.each<DependenciesConfig>([
		{ outdir: 'lexicons-vendor/', clean: true, followRefs: true },
		{ outdir: 'lexicons-vendor/', followRefs: true, sources: [] },
		{ outdir: 'lexicons-vendor/', sources: [NSID_SOURCE] },
	])('accepts dependencies: %j', (dependencies) => {
		const result = validateConfig({ dependencies }, { root: '/tmp/project' });

		expect(result.diagnostics).toEqual([]);
		expect(result.config?.dependencies).toEqual(dependencies);
	});

	it.each([
		[{ outdir: 'lexicons-vendor/' }, 'dependencies'],
		[{ outdir: 'lexicons-vendor/', followRefs: false, sources: [] }, 'dependencies'],
		[{ outdir: '', followRefs: true }, 'dependencies.outdir'],
		[
			{ outdir: 'lexicons-vendor/', followRefs: true, sources: [{ ...NSID_SOURCE, nsids: ['not-an-nsid'] }] },
			'dependencies.sources.0',
		],
	])('rejects dependencies: %j', (dependencies, at) => {
		const result = validateConfig({ dependencies }, { root: '/tmp/project' });

		expect(result.config).toBeUndefined();
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({
				code: 'config_invalid',
				location: expect.objectContaining({ path: expect.stringMatching(new RegExp(`^${at}`)) }),
			}),
		);
	});

	it('has types which only allow dependencies with sources or followRefs', () => {
		expectTypeOf({ outdir: '', followRefs: true as const }).toExtend<DependenciesConfig>();
		expectTypeOf({ outdir: '', sources: [NSID_SOURCE] }).toExtend<DependenciesConfig>();
		expectTypeOf({ outdir: '' }).not.toExtend<DependenciesConfig>();
		expectTypeOf({ outdir: '', followRefs: false as const }).not.toExtend<DependenciesConfig>();
	});
});

describe('findConfigFile and loadConfig', () => {
	it('walks up parent directories to discover lex.config.js', async () => {
		await using project = await createProject({ lexicons: ['lexicons/**/*.json'] });
		const nested = path.join(project.root, 'a/b/c');
		await fs.mkdir(nested, { recursive: true });

		expect(await findConfigFile(nested)).toBe(path.join(project.root, 'lex.config.js'));
		expect(await loadConfig({ cwd: nested })).toMatchObject({
			diagnostics: [],
			config: { root: project.root, lexicons: ['lexicons/**/*.json'] },
		});
	});

	it('returns config_not_found diagnostic for missing explicit config path', async () => {
		await using project = await createProject();
		const loaded = await loadConfig({ configPath: 'does-not-exist.js', cwd: project.root });

		expect(loaded).toMatchObject({ diagnostics: [{ code: 'config_not_found' }] });
		expect(loaded.config).toBeUndefined();
	});
});
