import { describe, expect, it } from 'vitest';

import { summarize } from '../_test-util/outcome.ts';
import { createProject } from '../_test-util/project.ts';
import { EXIT_DRIFT, EXIT_ERROR } from '../diagnostics.ts';

import { runPull } from './pull.ts';

describe('runPull()', () => {
	it.each([
		['--frozen along with --update', { frozen: true, update: true }],
		['patterns without --update', { patterns: ['com.example.*'] }],
	])('rejects %s', async (_name, options) => {
		const outcome = await runPull(options);

		expect(outcome).toMatchObject({ ok: false, exitCode: EXIT_ERROR });
		expect(summarize(outcome)).toEqual(['invalid_arguments']);
	});

	it('requires a lockfile when frozen', async () => {
		await using project = await createProject({
			dependencies: {
				outdir: 'lexicons-vendor/',
				sources: [{ type: 'atproto', mode: 'nsids', nsids: ['com.example.foo'] }],
			},
		});

		const outcome = await runPull({ cwd: project.root, frozen: true });
		expect(outcome).toMatchObject({ ok: false, exitCode: EXIT_DRIFT });
		expect(summarize(outcome)).toEqual(['lockfile_missing']);
	});
});
