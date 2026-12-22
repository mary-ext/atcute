import type { AtprotoDid, Nsid } from '@atcute/lexicons/syntax';

import { describe, expect, it, vi } from 'vitest';

import { AUTHORITY, type PublishedLexicon, createResolvers, makeDoc } from '../_test-util/lexicons.ts';
import { summarize } from '../_test-util/outcome.ts';
import { type TestProject, createProject } from '../_test-util/project.ts';
import type { AtprotoSourceConfig } from '../config.ts';
import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from '../diagnostics.ts';
import { type AtprotoPullResolvers, createAtprotoPullResolvers } from '../pull-sources/atproto.ts';

import { runPull } from './pull.ts';

vi.mock(import('../pull-sources/atproto.ts'), { spy: true });

const ALPHA = 'com.example.alpha';
const BETA = 'com.example.beta';

const publish = (id: Nsid, revision = 1, authority?: AtprotoDid): [Nsid, PublishedLexicon] => {
	const doc = makeDoc(id, { revision: { type: 'integer', const: revision } });
	return [id, { doc, recordCid: `bafy-${id}-${revision}`, authority }];
};

const nsidSource = (...nsids: Nsid[]): AtprotoSourceConfig => ({ type: 'atproto', mode: 'nsids', nsids });

const configFor = (...sources: AtprotoSourceConfig[]) => ({
	dependencies: { outdir: 'lexicons-vendor/', clean: true, sources },
});

const pull = (
	project: TestProject,
	resolvers: AtprotoPullResolvers,
	options?: Parameters<typeof runPull>[0],
) => {
	vi.mocked(createAtprotoPullResolvers).mockReturnValue(resolvers);
	return runPull({ cwd: project.root, ...options });
};

describe('runPull() with atproto sources', () => {
	it('vendors and locks what it pulled, then works offline', async () => {
		await using project = await createProject(configFor(nsidSource(ALPHA, BETA)));
		const published = new Map([publish(ALPHA), publish(BETA)]);

		expect(await pull(project, createResolvers(published))).toMatchObject({
			ok: true,
			exitCode: EXIT_OK,
			result: { added: [ALPHA, BETA] },
		});
		// without the `$type` that records have
		expect(await project.readJson('lexicons-vendor/com/example/alpha.json')).toEqual(
			published.get(ALPHA)!.doc,
		);
		expect(await project.locked()).toMatchObject({
			[ALPHA]: {
				type: 'atproto',
				authority: AUTHORITY,
				uri: `at://${AUTHORITY}/com.atproto.lexicon.schema/${ALPHA}`,
				recordCid: published.get(ALPHA)!.recordCid,
			},
		});

		const calls: Nsid[] = [];
		const offline = createResolvers(new Map(), { calls });
		for (const frozen of [false, true]) {
			expect(await pull(project, offline, { frozen })).toMatchObject({
				ok: true,
				exitCode: EXIT_OK,
				result: { unchanged: [ALPHA, BETA] },
			});
		}
		expect(calls).toEqual([]);
	});

	it('only looks up what a selective update matches', async () => {
		await using project = await createProject(configFor(nsidSource(ALPHA, BETA)));
		await pull(project, createResolvers(new Map([publish(ALPHA), publish(BETA)])));

		const calls: Nsid[] = [];
		const updated = createResolvers(new Map([publish(ALPHA, 2), publish(BETA, 2)]), { calls });

		expect(await pull(project, updated, { update: true, patterns: [ALPHA] })).toMatchObject({
			ok: true,
			result: { updated: [ALPHA], unchanged: [BETA] },
		});
		expect(calls).toEqual([ALPHA]);
	});

	it('preserves what it fails to update', async () => {
		await using project = await createProject(configFor(nsidSource(ALPHA, BETA)));
		const original = new Map([publish(ALPHA), publish(BETA)]);
		await pull(project, createResolvers(original));

		const published = new Map([publish(ALPHA, 2), publish(BETA, 2)]);
		const outcome = await pull(project, createResolvers(published, { failing: [BETA] }), { update: true });

		expect(outcome).toMatchObject({
			ok: false,
			exitCode: EXIT_ERROR,
			result: { updated: [ALPHA], preserved: [BETA] },
		});
		expect(summarize(outcome)).toContain(`pull_atproto_error: ${BETA}`);

		expect(await project.readJson('lexicons-vendor/com/example/beta.json')).toEqual(original.get(BETA)!.doc);
		expect(await project.locked()).toMatchObject({
			[ALPHA]: { recordCid: published.get(ALPHA)!.recordCid },
			[BETA]: { recordCid: original.get(BETA)!.recordCid },
		});
	});

	it('prunes what is no longer configured', async () => {
		await using project = await createProject(configFor(nsidSource(ALPHA, BETA)));
		const resolvers = createResolvers(new Map([publish(ALPHA), publish(BETA)]));
		await pull(project, resolvers);
		await project.configure(configFor(nsidSource(ALPHA)));

		const frozen = await pull(project, resolvers, { frozen: true });
		expect(frozen).toMatchObject({ ok: false, exitCode: EXIT_DRIFT });
		expect(summarize(frozen)).toContain(`lockfile_extra_entry: ${BETA}`);

		expect(await pull(project, resolvers)).toMatchObject({ ok: true, result: { removed: [BETA] } });
		expect(await project.exists('lexicons-vendor/com/example/beta.json')).toBe(false);
		expect(Object.keys(await project.locked())).toEqual([ALPHA]);
	});

	it('discovers the lexicons of an authority, filtered by pattern', async () => {
		await using project = await createProject(
			configFor({
				type: 'atproto',
				mode: 'authority',
				authority: AUTHORITY,
				pattern: ['com.example.feed.*'],
			}),
		);
		const resolvers = createResolvers(
			new Map([publish('com.example.feed.post'), publish('com.example.other.skip')]),
		);

		expect(await pull(project, resolvers)).toMatchObject({
			ok: true,
			result: { added: ['com.example.feed.post'] },
		});
		expect(await pull(project, resolvers, { frozen: true })).toMatchObject({ ok: true });
	});

	it('discovers the lexicons of several authorities named by handle', async () => {
		const authorities: Record<string, AtprotoDid> = {
			'alpha.example': 'did:web:alpha.example',
			'beta.example': 'did:web:beta.example',
		};

		await using project = await createProject(
			configFor(
				{ type: 'atproto', mode: 'authority', authority: 'alpha.example' },
				{ type: 'atproto', mode: 'authority', authority: 'beta.example' },
			),
		);
		const resolvers: AtprotoPullResolvers = {
			...createResolvers(
				new Map([
					publish(ALPHA, 1, authorities['alpha.example']),
					publish(BETA, 1, authorities['beta.example']),
				]),
			),
			handleResolver: { resolve: async (handle) => authorities[handle]! },
		};

		expect(await pull(project, resolvers)).toMatchObject({ ok: true, result: { added: [ALPHA, BETA] } });
		for (const frozen of [false, true]) {
			expect(await pull(project, resolvers, { frozen })).toMatchObject({
				ok: true,
				result: { unchanged: [ALPHA, BETA] },
			});
		}
	});

	it('keeps what a selective update does not match, even if unpublished', async () => {
		await using project = await createProject(
			configFor({ type: 'atproto', mode: 'authority', authority: AUTHORITY }),
		);
		await pull(project, createResolvers(new Map([publish(ALPHA), publish(BETA)])));

		const updated = createResolvers(new Map([publish(ALPHA, 2)]));
		expect(await pull(project, updated, { update: true, patterns: [ALPHA] })).toMatchObject({
			ok: true,
			result: { updated: [ALPHA], unchanged: [BETA], removed: [] },
		});
		expect(Object.keys(await project.locked())).toEqual([ALPHA, BETA]);
	});

	it('suggests a way to delete unmanaged files', async () => {
		await using project = await createProject({
			dependencies: { outdir: 'lexicons-vendor/', sources: [nsidSource(ALPHA)] },
		});
		const resolvers = createResolvers(new Map([publish(ALPHA)]));

		await pull(project, resolvers);
		await project.write('lexicons-vendor/com/example/stray.json', makeDoc('com.example.stray'));

		const outcome = await pull(project, resolvers, { frozen: true });
		expect(outcome.exitCode).toBe(EXIT_DRIFT);
		expect(outcome.diagnostics).toEqual([
			expect.objectContaining({
				code: 'lockfile_unmanaged_file',
				hint: expect.stringContaining('dependencies.clean: true'),
			}),
		]);
	});
});
