import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { findConfigFile, loadConfig, validateConfig } from './config.ts';

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lex-cli-config-test-'));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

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

	it('rejects overlapping export.outdir and dependencies.outdir', () => {
		const same = validateConfig(
			{
				dependencies: {
					outdir: 'lexicons/',
					sources: [{ type: 'git', remote: 'https://example.com/r.git', pattern: ['**/*.json'] }],
				},
				export: { outdir: 'lexicons' },
			},
			{ root: '/tmp/project' },
		);
		expect(same.config).toBeUndefined();
		expect(same.diagnostics.some((d) => d.code === 'config_outdir_overlap')).toBe(true);

		const nested = validateConfig(
			{
				dependencies: {
					outdir: 'lexicons/vendor/',
					sources: [{ type: 'git', remote: 'https://example.com/r.git', pattern: ['**/*.json'] }],
				},
				export: { outdir: 'lexicons/' },
			},
			{ root: '/tmp/project' },
		);
		expect(nested.config).toBeUndefined();
		expect(nested.diagnostics.some((d) => d.code === 'config_outdir_overlap')).toBe(true);
	});

	it('allows non-overlapping sibling directories sharing a name prefix', () => {
		const result = validateConfig(
			{
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'git', remote: 'https://example.com/r.git', pattern: ['**/*.json'] }],
				},
				export: { outdir: 'lexicons/' },
				generate: { outdir: 'src/lexicons/' },
			},
			{ root: '/tmp/project' },
		);

		expect(result.diagnostics).toEqual([]);
		expect(result.config).toBeDefined();
	});
});

describe('findConfigFile and loadConfig', () => {
	it('walks up parent directories to discover lex.config.js', async () => {
		const root = await createTempDir();
		const nested = path.join(root, 'a', 'b', 'c');
		await fs.mkdir(nested, { recursive: true });

		const configPath = path.join(root, 'lex.config.js');
		await fs.writeFile(configPath, `export default { lexicons: ['lexicons/**/*.json'] };\n`);

		expect(await findConfigFile(nested)).toBe(configPath);

		const loaded = await loadConfig({ cwd: nested });
		expect(loaded.diagnostics).toEqual([]);
		expect(loaded.config?.root).toBe(root);
		expect(loaded.config?.lexicons).toEqual(['lexicons/**/*.json']);
	});

	it('returns config_not_found diagnostic for missing explicit config path', async () => {
		const root = await createTempDir();
		const loaded = await loadConfig({ configPath: 'does-not-exist.js', cwd: root });

		expect(loaded.config).toBeUndefined();
		expect(loaded.diagnostics).toHaveLength(1);
		expect(loaded.diagnostics[0]?.code).toBe('config_not_found');
	});
});
