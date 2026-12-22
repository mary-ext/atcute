import { describe, expect, it } from 'vitest';

import { makeDoc } from '../_test-util/lexicons.ts';
import { summarize } from '../_test-util/outcome.ts';
import { createProject } from '../_test-util/project.ts';
import type { DependenciesConfig } from '../config.ts';

import { runCheck } from './check.ts';

const DEPENDENCIES: DependenciesConfig = {
	outdir: 'lexicons-vendor/',
	sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs'] }],
};

describe('runCheck()', () => {
	it('accepts references to dependencies and external mappings', async () => {
		await using project = await createProject(
			{
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: DEPENDENCIES,
				generate: {
					outdir: 'src/lexicons/',
					mappings: [{ nsid: ['com.atproto.*'], imports: '@atcute/atproto' }],
				},
			},
			{
				'lexicons-src/post.json': makeDoc('com.example.post', {
					text: { type: 'string', knownValues: ['app.bsky.actor.defs#softToken'] },
					ref: { type: 'ref', ref: 'com.atproto.repo.strongRef' },
					dep: { type: 'ref', ref: 'org.other.defs' },
				}),
				'lexicons-vendor/org/other/defs.json': makeDoc('org.other.defs'),
			},
		);

		expect(await runCheck({ cwd: project.root })).toEqual({
			ok: true,
			exitCode: 0,
			diagnostics: [],
			result: { ownedCount: 1, dependencyCount: 1, checkedRefsCount: 2 },
		});
	});

	it('reports every error at once', async () => {
		await using project = await createProject(
			{ lexicons: ['lexicons-src/**/*.json'], dependencies: DEPENDENCIES },
			{
				'lexicons-src/01-broken.json': '{ not json',
				'lexicons-src/02-bad-schema.json': { lexicon: 1, id: 'not-an-nsid', defs: {} },
				'lexicons-src/03-bad-lint.json': makeDoc('com.example.badLint', {
					field: { type: 'integer', minimum: 2, maximum: 1 },
				}),
				'lexicons-src/04-bad-refs.json': makeDoc('com.example.badRefs', {
					missingNs: { type: 'ref', ref: 'com.missing.thing' },
					missingDef: { type: 'ref', ref: 'org.other.defs#doesNotExist' },
				}),
				'lexicons-src/05-dup.json': makeDoc('org.other.dup'),
				'lexicons-vendor/org/other/defs.json': makeDoc('org.other.defs'),
				'lexicons-vendor/org/other/dup.json': makeDoc('org.other.dup'),
			},
		);

		const outcome = await runCheck({ cwd: project.root });
		expect(outcome).toMatchObject({ ok: false, exitCode: 1 });
		expect(summarize(outcome).toSorted()).toEqual([
			'lexicon_duplicate: org.other.dup',
			'lexicon_json_error',
			'lexicon_lint_error: com.example.badLint',
			'lexicon_schema_invalid',
			'unresolved_def: com.example.badRefs',
			'unresolved_ref: com.example.badRefs',
		]);
		expect(outcome.diagnostics.find((d) => d.code === 'lexicon_lint_error')?.location).toEqual({
			file: 'lexicons-src/03-bad-lint.json',
			nsid: 'com.example.badLint',
			path: 'defs.main.properties.field.minimum',
		});
	});

	it('loads files matched by several patterns once', async () => {
		await using project = await createProject(
			{ lexicons: ['lexicons/**/*.json', 'lexicons/com/**/*.json'] },
			{ 'lexicons/com/example/item.json': makeDoc('com.example.item') },
		);

		expect(await runCheck({ cwd: project.root })).toMatchObject({
			ok: true,
			diagnostics: [],
			result: { ownedCount: 1 },
		});
	});
});
