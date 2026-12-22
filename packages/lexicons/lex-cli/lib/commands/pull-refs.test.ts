import type { LexDefinableField } from '@atcute/lexicon-doc';
import type { Nsid } from '@atcute/lexicons/syntax';

import { describe, expect, it, vi } from 'vitest';

import { createRemote } from '../_test-util/git.ts';
import { type PublishedLexicon, createResolvers, makeDoc } from '../_test-util/lexicons.ts';
import { summarize } from '../_test-util/outcome.ts';
import { type TestProject, createProject } from '../_test-util/project.ts';
import { EXIT_DRIFT, EXIT_ERROR } from '../diagnostics.ts';
import { LOCKFILE_FILENAME } from '../lockfile.ts';
import { createAtprotoPullResolvers } from '../pull-sources/atproto.ts';

import { runPull } from './pull.ts';

vi.mock(import('../pull-sources/atproto.ts'), { spy: true });

const refTo = (...refs: string[]): Record<string, LexDefinableField> => {
	return Object.fromEntries(refs.map((ref, idx) => [`ref${idx}`, { type: 'ref', ref }]));
};

const publish = (id: Nsid, ...refs: string[]): [Nsid, PublishedLexicon] => {
	return [id, { doc: makeDoc(id, refTo(...refs)), recordCid: `bafy-${id}` }];
};

const mockPublished = (...published: [Nsid, PublishedLexicon][]) => {
	const calls: Nsid[] = [];
	const resolvers = createResolvers(new Map(published), { calls });
	vi.mocked(createAtprotoPullResolvers).mockReturnValue(resolvers);

	return calls;
};

const requiredBy = async (project: TestProject) => {
	const dependencies = await project.locked();
	return Object.fromEntries(Object.entries(dependencies).map(([nsid, entry]) => [nsid, entry.requiredBy]));
};

describe('runPull() with followRefs', () => {
	it('pulls what owned and pulled lexicons refer to', async () => {
		await using project = await createProject(
			{
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					followRefs: true,
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.dep.root'] }],
				},
				generate: {
					outdir: 'src/lexicons/',
					mappings: [{ nsid: ['com.atproto.*'], imports: '@atcute/atproto' }],
				},
			},
			{
				'lexicons-src/owned.json': makeDoc('com.owned.record', {
					// covered by a mapping
					...refTo('org.dep.shared', 'com.atproto.repo.strongRef'),
					// only a suggestion
					kind: { type: 'string', knownValues: ['org.soft.token#ignored'] },
				}),
			},
		);

		mockPublished(
			publish('org.dep.root', 'org.dep.shared'),
			publish('org.dep.shared', 'org.dep.leaf'),
			publish('org.dep.leaf'),
		);

		expect(await runPull({ cwd: project.root })).toMatchObject({
			ok: true,
			result: { added: ['org.dep.leaf', 'org.dep.root', 'org.dep.shared'] },
		});
		expect(await requiredBy(project)).toEqual({
			'org.dep.root': undefined,
			'org.dep.shared': ['com.owned.record', 'org.dep.root'],
			'org.dep.leaf': ['org.dep.shared'],
		});
		expect(await runPull({ cwd: project.root, frozen: true })).toMatchObject({ ok: true });
	});

	it('works without any sources, naming what refers to a missing lexicon', async () => {
		await using project = await createProject(
			{
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: { outdir: 'lexicons-vendor/', clean: true, followRefs: true },
			},
			{ 'lexicons-src/app.json': makeDoc('com.app.record', refTo('org.dep.known')) },
		);
		mockPublished(publish('org.dep.known'));

		expect(await runPull({ cwd: project.root })).toMatchObject({
			ok: true,
			result: { added: ['org.dep.known'] },
		});
		expect(await requiredBy(project)).toEqual({ 'org.dep.known': ['com.app.record'] });
		expect(await runPull({ cwd: project.root, frozen: true })).toMatchObject({ ok: true });

		await project.write(
			'lexicons-src/app.json',
			makeDoc('com.app.record', refTo('org.dep.known', 'org.dep.missing')),
		);

		const frozen = await runPull({ cwd: project.root, frozen: true });
		expect(frozen).toMatchObject({ ok: false, exitCode: EXIT_DRIFT });
		expect(frozen.diagnostics).toContainEqual(
			expect.objectContaining({
				code: 'lockfile_missing_entry',
				message: expect.stringContaining('com.app.record'),
			}),
		);

		const outcome = await runPull({ cwd: project.root });
		expect(outcome.ok).toBe(false);
		expect(outcome.diagnostics).toContainEqual(
			expect.objectContaining({
				code: 'pull_transitive_ref_error',
				message: expect.stringMatching(/org\.dep\.missing.*com\.app\.record/),
			}),
		);
	});

	it('resolves references made by git sources over atproto', async () => {
		await using remote = await createRemote();
		await remote.commit({ 'lexicons/post.json': makeDoc('com.gitrepo.post', refTo('org.external.tag')) });
		await using project = await createProject({
			dependencies: {
				outdir: 'lexicons-vendor/',
				clean: true,
				followRefs: true,
				sources: [{ type: 'git', remote: remote.url, pattern: ['lexicons/**/*.json'] }],
			},
		});
		mockPublished(publish('org.external.tag'));

		expect(await runPull({ cwd: project.root })).toMatchObject({
			ok: true,
			result: { added: ['com.gitrepo.post', 'org.external.tag'] },
		});
		expect(await project.locked()).toMatchObject({
			'com.gitrepo.post': { type: 'git' },
			'org.external.tag': { type: 'atproto', requiredBy: ['com.gitrepo.post'] },
		});
		expect(await runPull({ cwd: project.root, frozen: true })).toMatchObject({ ok: true });
	});

	it('stops if it cannot tell which references are covered by imports', async () => {
		await using project = await createProject(
			{
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: { outdir: 'lexicons-vendor/', followRefs: true },
				generate: { outdir: 'src/lexicons/', imports: ['@atcute/does-not-exist-pkg'] },
			},
			{ 'lexicons-src/app.json': makeDoc('com.app.record', refTo('com.atproto.repo.strongRef')) },
		);
		const calls = mockPublished();

		const outcome = await runPull({ cwd: project.root });
		expect(outcome).toMatchObject({ ok: false, exitCode: EXIT_ERROR });
		expect(summarize(outcome)).toContain('import_resolve_error');
		expect(calls).toEqual([]);
		expect(await project.exists(LOCKFILE_FILENAME)).toBe(false);

		await project.write(LOCKFILE_FILENAME, { version: 1, dependencies: {} });
		const frozen = await runPull({ cwd: project.root, frozen: true });
		expect(frozen).toMatchObject({ ok: false, exitCode: EXIT_ERROR });
		expect(summarize(frozen)).toContain('import_resolve_error');
	});
});
