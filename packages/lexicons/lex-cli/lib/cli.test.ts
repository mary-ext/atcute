import * as path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createProject } from './_test-util/project.ts';

const { argv, exitCode } = process;

/** runs the CLI, which does its work as soon as it's imported */
const runCli = async (...args: string[]) => {
	let stdout = '';
	let stderr = '';
	vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => ((stdout += String(chunk)), true));
	vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => ((stderr += String(chunk)), true));

	process.argv = [...argv.slice(0, 2), ...args];

	vi.resetModules();
	await import('./cli.ts');

	return { exitCode: process.exitCode, stdout, stderr };
};

beforeEach(() => {
	process.exitCode = undefined;
});

afterEach(() => {
	vi.restoreAllMocks();
	process.argv = argv;
	process.exitCode = exitCode;
});

it('prints outcomes as JSON, exiting with their code', async () => {
	await using project = await createProject({
		dependencies: {
			outdir: 'lexicons-vendor/',
			sources: [{ type: 'atproto', mode: 'nsids', nsids: ['com.example.foo'] }],
		},
	});

	const result = await runCli(
		'pull',
		'--frozen',
		'--json',
		'--config',
		path.join(project.root, 'lex.config.js'),
	);

	expect(result).toMatchObject({ exitCode: 2, stderr: '' });
	expect(JSON.parse(result.stdout)).toMatchObject({
		ok: false,
		exitCode: 2,
		diagnostics: [{ code: 'lockfile_missing' }],
	});
});

it('prints diagnostics to stderr otherwise', async () => {
	await using project = await createProject(undefined, {
		'lex.config.js': `export default { pull: { outdir: 'lexicons/', sources: [] } };`,
	});

	const result = await runCli('check', '--config', path.join(project.root, 'lex.config.js'));

	expect(result).toMatchObject({ exitCode: 1, stdout: '' });
	expect(result.stderr).toContain('config_legacy_field');
});
