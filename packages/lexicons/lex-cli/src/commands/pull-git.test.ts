import { describe, expect, it } from 'vitest';

import { createRemote } from '../_test-util/git.ts';
import { makeDoc } from '../_test-util/lexicons.ts';
import { summarize } from '../_test-util/outcome.ts';
import { createProject } from '../_test-util/project.ts';
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from '../diagnostics.ts';

import { runPull } from './pull.ts';

const POST = 'com.example.post';
const POST_FILE = 'lexicons/com/example/post.json';
const VENDORED_POST_FILE = 'lexicons-vendor/com/example/post.json';

const post = (maxLength: number) => makeDoc(POST, { text: { type: 'string', maxLength } });

const setup = async (files: Record<string, unknown>) => {
	const remote = await createRemote();
	const rev = await remote.commit(files);
	const project = await createProject({
		dependencies: {
			outdir: 'lexicons-vendor/',
			clean: true,
			sources: [{ type: 'git', remote: remote.url, pattern: ['lexicons/**/*.json'] }],
		},
	});

	const initial = await runPull({ cwd: project.root });
	expect(initial.diagnostics).toEqual([]);

	return {
		remote,
		rev,
		project,
		initial,
		pull: (options?: Parameters<typeof runPull>[0]) => runPull({ cwd: project.root, ...options }),
		async [Symbol.asyncDispose]() {
			await Promise.all([remote[Symbol.asyncDispose](), project[Symbol.asyncDispose]()]);
		},
	};
};

// most of the time is spent waiting for git
describe.concurrent('runPull() with git sources', () => {
	it('vendors and locks what it pulled', async () => {
		await using env = await setup({ [POST_FILE]: post(100), 'other/ignored.json': makeDoc('com.example.a') });

		expect(env.initial).toMatchObject({ ok: true, exitCode: EXIT_OK, result: { added: [POST] } });
		expect(await env.project.readJson(VENDORED_POST_FILE)).toEqual(post(100));
		expect(await env.project.locked()).toEqual({
			[POST]: {
				type: 'git',
				remote: env.remote.url,
				rev: env.rev,
				path: POST_FILE,
				cid: expect.any(String),
			},
		});

		expect(await env.pull({ frozen: true })).toMatchObject({ ok: true, result: { unchanged: [POST] } });
	});

	it('stays on the locked commit until updated', async () => {
		await using env = await setup({ [POST_FILE]: post(100) });
		const updatedRev = await env.remote.commit({ [POST_FILE]: post(200) });

		expect(await env.pull()).toMatchObject({ ok: true, result: { unchanged: [POST], updated: [] } });

		// even when it has to be fetched again
		await env.project.remove(VENDORED_POST_FILE);
		expect(await env.pull()).toMatchObject({ ok: true });
		expect(await env.project.readJson(VENDORED_POST_FILE)).toEqual(post(100));
		expect(await env.project.locked()).toMatchObject({ [POST]: { rev: env.rev } });

		expect(await env.pull({ update: true })).toMatchObject({ ok: true, result: { updated: [POST] } });
		expect(await env.project.readJson(VENDORED_POST_FILE)).toEqual(post(200));
		expect(await env.project.locked()).toMatchObject({ [POST]: { rev: updatedRev } });
	});

	it('reports missing and edited files when frozen, without touching them', async () => {
		await using env = await setup({ [POST_FILE]: post(100) });

		await env.project.write(VENDORED_POST_FILE, post(999));
		const edited = await env.pull({ frozen: true });
		expect(edited).toMatchObject({ ok: false, exitCode: EXIT_DRIFT });
		expect(summarize(edited)).toEqual([`lockfile_cid_mismatch: ${POST}`]);
		expect(await env.project.readJson(VENDORED_POST_FILE)).toEqual(post(999));

		await env.project.remove(VENDORED_POST_FILE);
		const missing = await env.pull({ frozen: true });
		expect(missing).toMatchObject({ ok: false, exitCode: EXIT_DRIFT });
		expect(summarize(missing)).toEqual([`lockfile_file_missing: ${POST}`]);
		expect(await env.project.exists(VENDORED_POST_FILE)).toBe(false);
	});

	it('keeps what a selective update does not match, even if removed upstream', async () => {
		const [a, b] = ['com.example.a', 'com.example.b'] as const;

		await using env = await setup({ 'lexicons/a.json': makeDoc(a), 'lexicons/b.json': makeDoc(b) });
		await env.remote.commit({ 'lexicons/a.json': makeDoc(a, { text: { type: 'integer' } }) });

		expect(await env.pull({ update: true, patterns: [a] })).toMatchObject({
			ok: true,
			result: { updated: [a], unchanged: [b], removed: [] },
		});
		expect(Object.keys(await env.project.locked())).toEqual([a, b]);
		expect(await env.project.exists('lexicons-vendor/com/example/b.json')).toBe(true);
	});

	it('reports remotes it cannot clone', async () => {
		await using project = await createProject();
		await project.configure({
			dependencies: {
				outdir: 'lexicons-vendor/',
				sources: [{ type: 'git', remote: `${project.root}/nonexistent`, pattern: ['**/*.json'] }],
			},
		});

		const outcome = await runPull({ cwd: project.root });
		expect(outcome).toMatchObject({ ok: false, exitCode: EXIT_ERROR });
		expect(summarize(outcome)).toContain('pull_git_error');
	});
});
