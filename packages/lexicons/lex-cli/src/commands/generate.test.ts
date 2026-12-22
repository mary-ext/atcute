import { describe, expect, it } from 'vitest';

import { makeDoc } from '../_test-util/lexicons.ts';
import { summarize } from '../_test-util/outcome.ts';
import { createProject } from '../_test-util/project.ts';

import { runGenerate } from './generate.ts';

describe('runGenerate()', () => {
	it('generates owned lexicons and dependencies, except ones covered by mappings', async () => {
		await using project = await createProject(
			{
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [
						{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs', 'com.atproto.repo.strongRef'] },
					],
				},
				generate: {
					outdir: 'src/lexicons/',
					mappings: [{ nsid: ['com.atproto.*'], imports: '@atcute/atproto' }],
					clean: true,
				},
			},
			{
				'lexicons-src/post.json': makeDoc('com.example.post', {
					ref: { type: 'ref', ref: 'com.atproto.repo.strongRef' },
					dep: { type: 'ref', ref: 'org.other.defs' },
				}),
				'lexicons-vendor/org/other/defs.json': makeDoc('org.other.defs'),
				'lexicons-vendor/com/atproto/repo/strongRef.json': makeDoc('com.atproto.repo.strongRef'),
				'src/lexicons/stale.ts': '',
			},
		);

		expect(await runGenerate({ cwd: project.root })).toMatchObject({
			ok: true,
			exitCode: 0,
			result: { lexiconCount: 2, filesWritten: 3 },
		});

		const post = await project.read('src/lexicons/types/com/example/post.ts');
		expect(post).toContain(`from "@atcute/atproto"`);
		expect(post).toContain(`from "../../org/other/defs.js"`);

		expect(await project.exists('src/lexicons/types/org/other/defs.ts')).toBe(true);
		expect(await project.exists('src/lexicons/types/com/atproto/repo/strongRef.ts')).toBe(false);
		expect(await project.exists('src/lexicons/stale.ts')).toBe(false);
	});

	it('leaves the output directory alone on errors', async () => {
		await using project = await createProject(
			{ lexicons: ['lexicons-src/**/*.json'], generate: { outdir: 'src/lexicons/', clean: true } },
			{
				'lexicons-src/broken.json': makeDoc('com.example.broken', {
					missing: { type: 'ref', ref: 'com.missing.schema' },
				}),
				'src/lexicons/keep-me.txt': 'intact',
			},
		);

		const outcome = await runGenerate({ cwd: project.root });
		expect(outcome).toMatchObject({ ok: false, exitCode: 1 });
		expect(summarize(outcome)).toEqual(['unresolved_ref: com.example.broken']);
		expect(await project.read('src/lexicons/keep-me.txt')).toBe('intact');
	});
});
