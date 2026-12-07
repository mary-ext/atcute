import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import type { LexDefinableField, LexiconDoc } from '@atcute/lexicon-doc';
import type { AtprotoDid, Nsid } from '@atcute/lexicons/syntax';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { EXIT_DRIFT, EXIT_ERROR, EXIT_OK } from '../diagnostics.ts';
import { runGit } from '../git.ts';
import { LOCKFILE_FILENAME, readLockfile } from '../lockfile.ts';
import type { AtprotoPullResolvers } from '../pull-sources/atproto.ts';

import { runPull } from './pull.ts';

let mockAtprotoResolvers: AtprotoPullResolvers | undefined;

vi.mock('../pull-sources/atproto.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../pull-sources/atproto.ts')>();
	return {
		...actual,
		createAtprotoPullResolvers: () => {
			if (mockAtprotoResolvers === undefined) {
				throw new Error(`mockAtprotoResolvers not configured for test`);
			}
			return mockAtprotoResolvers;
		},
	};
});

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const SAMPLE_DID: AtprotoDid = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';

const createTempDir = async (prefix = 'lex-cli-pull-test-'): Promise<string> => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

const writeJson = async (filepath: string, value: unknown): Promise<void> => {
	await fs.mkdir(path.dirname(filepath), { recursive: true });
	await fs.writeFile(filepath, JSON.stringify(value, null, 2) + '\n');
};

const makeDoc = (
	id: Nsid,
	properties: Record<string, LexDefinableField> = { text: { type: 'string' } },
): LexiconDoc => ({
	lexicon: 1,
	id,
	defs: {
		main: {
			type: 'object',
			properties,
		},
	},
});

const createLocalGitRepo = async (files: Record<string, unknown>): Promise<{ dir: string; rev: string }> => {
	const dir = await createTempDir('lex-cli-git-remote-');
	await runGit(['-C', dir, 'init', '-b', 'main']);
	await runGit(['-C', dir, 'config', 'user.email', 'test@example.com']);
	await runGit(['-C', dir, 'config', 'user.name', 'Test']);
	for (const [relPath, content] of Object.entries(files)) {
		await writeJson(path.join(dir, relPath), content);
	}
	await runGit(['-C', dir, 'add', '.']);
	await runGit(['-C', dir, 'commit', '-m', 'initial']);
	const rev = (await runGit(['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
	return { dir, rev };
};

const commitToLocalGitRepo = async (
	dir: string,
	files: Record<string, unknown>,
	message = 'update',
): Promise<string> => {
	for (const [relPath, content] of Object.entries(files)) {
		await writeJson(path.join(dir, relPath), content);
	}
	await runGit(['-C', dir, 'add', '.']);
	await runGit(['-C', dir, 'commit', '-m', message]);
	return (await runGit(['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
};

const createMockAtprotoResolvers = (
	records: Map<Nsid, { doc: LexiconDoc; recordCid: string; authority?: AtprotoDid }>,
	options: { failing?: Set<Nsid>; calls?: Nsid[] } = {},
): AtprotoPullResolvers => {
	const failing = options.failing ?? new Set<Nsid>();
	const calls = options.calls;

	return {
		authorityResolver: {
			async resolve(nsid) {
				calls?.push(nsid);
				if (failing.has(nsid)) {
					throw new Error(`simulated DNS outage for ${nsid}`);
				}
				const entry = records.get(nsid);
				if (!entry) {
					throw new Error(`unknown nsid ${nsid}`);
				}
				return entry.authority ?? SAMPLE_DID;
			},
		},
		didDocumentResolver: {
			async resolve(did) {
				return { id: did };
			},
		},
		handleResolver: {
			async resolve() {
				return SAMPLE_DID;
			},
		},
		listAuthorityLexicons: async (authority) => {
			const nsids: Nsid[] = [];
			for (const [nsid, entry] of records) {
				if ((entry.authority ?? SAMPLE_DID) === authority) {
					nsids.push(nsid);
				}
			}
			return nsids;
		},
		schemaResolver: {
			async resolve(authority, nsid) {
				if (failing.has(nsid)) {
					throw new Error(`simulated PDS outage for ${nsid}`);
				}
				const entry = records.get(nsid);
				if (!entry) {
					throw new Error(`missing record ${nsid}`);
				}
				// simulate PDS returning `$type` on raw schema
				const withType = { ...entry.doc, $type: 'com.atproto.lexicon.schema' } as LexiconDoc;
				return {
					uri: `at://${authority}/com.atproto.lexicon.schema/${nsid}`,
					cid: entry.recordCid,
					rawSchema: withType,
					schema: withType,
				};
			},
		},
	};
};

afterEach(async () => {
	mockAtprotoResolvers = undefined;
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe('runPull with git sources and lockfile', () => {
	it('locks rev + cid on initial pull, honors lockfile on sync, updates on --update, and verifies with --frozen', async () => {
		const remote = await createLocalGitRepo({
			'lexicons/com/example/post.json': makeDoc('com.example.post', {
				text: { type: 'string', maxLength: 100 },
			}),
		});

		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{
							type: 'git',
							remote: ${JSON.stringify(remote.dir)},
							pattern: ['lexicons/**/*.json'],
						},
					],
				},
			};\n`,
		);

		// 1. initial pull creates vendored file and lex.lock.json (no README.md)
		const first = await runPull({ cwd: root });
		expect(first.ok).toBe(true);
		expect(first.exitCode).toBe(EXIT_OK);
		expect(first.result?.added).toEqual(['com.example.post']);
		await expect(fs.access(path.join(root, 'lexicons-vendor/README.md'))).rejects.toThrow();

		const lock1 = await readLockfile(root);
		expect(lock1.lockfile?.dependencies['com.example.post']).toMatchObject({
			type: 'git',
			remote: remote.dir,
			rev: remote.rev,
			path: 'lexicons/com/example/post.json',
		});

		// 2. --frozen passes offline
		const frozenOk = await runPull({ cwd: root, frozen: true });
		expect(frozenOk.ok).toBe(true);
		expect(frozenOk.exitCode).toBe(EXIT_OK);
		expect(frozenOk.result?.unchanged).toEqual(['com.example.post']);

		// 3. upstream advances, but default `pull` honors lex.lock.json and does NOT advance rev
		const rev2 = await commitToLocalGitRepo(remote.dir, {
			'lexicons/com/example/post.json': makeDoc('com.example.post', {
				text: { type: 'string', maxLength: 200 },
			}),
		});

		const syncAgain = await runPull({ cwd: root });
		expect(syncAgain.ok).toBe(true);
		expect(syncAgain.result?.unchanged).toEqual(['com.example.post']);
		expect(syncAgain.result?.updated).toEqual([]);
		expect((await readLockfile(root)).lockfile?.dependencies['com.example.post']).toMatchObject({
			rev: remote.rev,
		});

		// 4. deleting vendored file causes --frozen to exit 2, and default `pull` restores pinned rev
		const vendoredPath = path.join(root, 'lexicons-vendor/com/example/post.json');
		await fs.rm(vendoredPath);

		const frozenMissing = await runPull({ cwd: root, frozen: true });
		expect(frozenMissing.ok).toBe(false);
		expect(frozenMissing.exitCode).toBe(EXIT_DRIFT);
		expect(frozenMissing.diagnostics.some((d) => d.code === 'lockfile_file_missing')).toBe(true);

		const restored = await runPull({ cwd: root });
		expect(restored.ok).toBe(true);
		const restoredJson = JSON.parse(await fs.readFile(vendoredPath, 'utf8'));
		expect(restoredJson.defs.main.properties.text.maxLength).toBe(100);
		expect((await readLockfile(root)).lockfile?.dependencies['com.example.post']).toMatchObject({
			rev: remote.rev,
		});

		// 5. manual edit on disk triggers CID drift in --frozen without touching disk
		await writeJson(vendoredPath, makeDoc('com.example.post', { text: { type: 'string', maxLength: 999 } }));
		const frozenEdited = await runPull({ cwd: root, frozen: true });
		expect(frozenEdited.ok).toBe(false);
		expect(frozenEdited.exitCode).toBe(EXIT_DRIFT);
		expect(frozenEdited.diagnostics.some((d) => d.code === 'lockfile_cid_mismatch')).toBe(true);

		// 6. --update advances to rev2
		const updated = await runPull({ cwd: root, update: true });
		expect(updated.ok).toBe(true);
		expect(updated.result?.updated).toEqual(['com.example.post']);
		expect((await readLockfile(root)).lockfile?.dependencies['com.example.post']).toMatchObject({
			rev: rev2,
		});
		const updatedJson = JSON.parse(await fs.readFile(vendoredPath, 'utf8'));
		expect(updatedJson.defs.main.properties.text.maxLength).toBe(200);
	});
});

describe('runPull with atproto sources, selective --update, and outage safety', () => {
	it('honors lockfile offline on sync, strips $type, supports selective --update, and preserves files on outage', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{
							type: 'atproto',
							mode: 'nsids',
							nsids: ['com.example.alpha', 'com.example.beta'],
						},
					],
				},
			};\n`,
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			[
				'com.example.alpha',
				{
					doc: makeDoc('com.example.alpha', { v: { type: 'integer', const: 1 } }),
					recordCid: 'bafyreialpha1',
				},
			],
			[
				'com.example.beta',
				{ doc: makeDoc('com.example.beta', { v: { type: 'integer', const: 1 } }), recordCid: 'bafyreibeta1' },
			],
		]);

		// initial pull
		const initialCalls: Nsid[] = [];
		mockAtprotoResolvers = createMockAtprotoResolvers(records, { calls: initialCalls });
		const first = await runPull({ cwd: root });
		expect(first.ok).toBe(true);
		expect(first.result?.added).toEqual(['com.example.alpha', 'com.example.beta']);
		expect(initialCalls).toHaveLength(2);

		// $type should be stripped from on-disk JSON
		const alphaOnDisk = JSON.parse(
			await fs.readFile(path.join(root, 'lexicons-vendor/com/example/alpha.json'), 'utf8'),
		);
		expect('$type' in alphaOnDisk).toBe(false);

		// default sync should make ZERO network calls
		const syncCalls: Nsid[] = [];
		mockAtprotoResolvers = createMockAtprotoResolvers(records, { calls: syncCalls });
		const synced = await runPull({ cwd: root });
		expect(synced.ok).toBe(true);
		expect(syncCalls).toEqual([]);
		expect(synced.result?.unchanged).toEqual(['com.example.alpha', 'com.example.beta']);

		// selective --update updates only alpha
		records.set('com.example.alpha', {
			doc: makeDoc('com.example.alpha', { v: { type: 'integer', const: 2 } }),
			recordCid: 'bafyreialpha2',
		});
		records.set('com.example.beta', {
			doc: makeDoc('com.example.beta', { v: { type: 'integer', const: 2 } }),
			recordCid: 'bafyreibeta2',
		});

		const selectiveCalls: Nsid[] = [];
		mockAtprotoResolvers = createMockAtprotoResolvers(records, { calls: selectiveCalls });
		const selective = await runPull({
			cwd: root,
			update: true,
			patterns: ['com.example.alpha'],
		});
		expect(selective.ok).toBe(true);
		expect(selectiveCalls).toEqual(['com.example.alpha']);
		expect(selective.result?.updated).toEqual(['com.example.alpha']);
		expect(selective.result?.unchanged).toEqual(['com.example.beta']);

		// outage safety: updating all while beta fails preserves beta on disk & lockfile even with clean: true
		records.set('com.example.alpha', {
			doc: makeDoc('com.example.alpha', { v: { type: 'integer', const: 3 } }),
			recordCid: 'bafyreialpha3',
		});

		mockAtprotoResolvers = createMockAtprotoResolvers(records, {
			failing: new Set<Nsid>(['com.example.beta']),
		});
		const outage = await runPull({
			cwd: root,
			update: true,
		});
		expect(outage.ok).toBe(false);
		expect(outage.exitCode).toBe(EXIT_ERROR);
		expect(outage.result?.updated).toEqual(['com.example.alpha']);
		expect(outage.result?.preserved).toEqual(['com.example.beta']);
		expect(
			outage.diagnostics.some(
				(d) => d.code === 'pull_atproto_error' && d.location?.nsid === 'com.example.beta',
			),
		).toBe(true);

		// beta is STILL intact on disk and in lex.lock.json!
		const betaDisk = JSON.parse(
			await fs.readFile(path.join(root, 'lexicons-vendor/com/example/beta.json'), 'utf8'),
		);
		expect(betaDisk.defs.main.properties.v.const).toBe(1);
		const lockAfterOutage = await readLockfile(root);
		expect(lockAfterOutage.lockfile?.dependencies['com.example.beta']).toMatchObject({
			recordCid: 'bafyreibeta1',
		});
		expect(lockAfterOutage.lockfile?.dependencies['com.example.alpha']).toMatchObject({
			recordCid: 'bafyreialpha3',
		});

		// dropping beta from config triggers lockfile_extra_entry in --frozen, and sync removes beta
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{
							type: 'atproto',
							mode: 'nsids',
							nsids: ['com.example.alpha'],
						},
					],
				},
			};\n`,
		);

		const frozenDropped = await runPull({ cwd: root, frozen: true });
		expect(frozenDropped.ok).toBe(false);
		expect(frozenDropped.exitCode).toBe(EXIT_DRIFT);
		expect(
			frozenDropped.diagnostics.some(
				(d) => d.code === 'lockfile_extra_entry' && d.location?.nsid === 'com.example.beta',
			),
		).toBe(true);

		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const pruned = await runPull({ cwd: root });
		expect(pruned.ok).toBe(true);
		expect(pruned.result?.removed).toEqual(['com.example.beta']);
		await expect(fs.access(path.join(root, 'lexicons-vendor/com/example/beta.json'))).rejects.toThrow();
	});

	it('discovers authority sources, filters by pattern, and verifies offline with --frozen', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{
							type: 'atproto',
							mode: 'authority',
							authority: ${JSON.stringify(SAMPLE_DID)},
							pattern: ['com.example.feed.*'],
						},
					],
				},
			};\n`,
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			['com.example.feed.post', { doc: makeDoc('com.example.feed.post'), recordCid: 'bafyreipost' }],
			['com.example.other.skip', { doc: makeDoc('com.example.other.skip'), recordCid: 'bafyreiskip' }],
		]);

		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const pulled = await runPull({ cwd: root });
		expect(pulled.ok).toBe(true);
		expect(pulled.result?.added).toEqual(['com.example.feed.post']);

		const frozen = await runPull({ cwd: root, frozen: true });
		expect(frozen.ok).toBe(true);
		expect(frozen.exitCode).toBe(EXIT_OK);
	});

	it('handles multiple handle-based authority sources cleanly across sync and --frozen', async () => {
		const root = await createTempDir();
		const didA: AtprotoDid = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';
		const didB: AtprotoDid = 'did:plc:z72i7hdynmk6r22z27h6tvur';

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{ type: 'atproto', mode: 'authority', authority: 'alpha.example' },
						{ type: 'atproto', mode: 'authority', authority: 'beta.example' },
					],
				},
			};\n`,
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string; authority?: AtprotoDid }>([
			['com.alpha.item', { doc: makeDoc('com.alpha.item'), recordCid: 'bafyreialpha', authority: didA }],
			['com.beta.item', { doc: makeDoc('com.beta.item'), recordCid: 'bafyreibeta', authority: didB }],
		]);

		mockAtprotoResolvers = {
			...createMockAtprotoResolvers(records),
			handleResolver: {
				async resolve(handle) {
					if (handle === 'alpha.example') {
						return didA;
					}
					if (handle === 'beta.example') {
						return didB;
					}
					throw new Error(`unknown handle ${handle}`);
				},
			},
		};

		const initial = await runPull({ cwd: root });
		expect(initial.ok).toBe(true);
		expect(initial.result?.added).toEqual(['com.alpha.item', 'com.beta.item']);

		const synced = await runPull({ cwd: root });
		expect(synced.ok).toBe(true);
		expect(synced.result?.unchanged).toEqual(['com.alpha.item', 'com.beta.item']);

		const frozen = await runPull({ cwd: root, frozen: true });
		expect(frozen.ok).toBe(true);
		expect(frozen.exitCode).toBe(EXIT_OK);
	});
});

describe('runPull with opt-in dependencies.followRefs: true', () => {
	it('follows transitive refs from owned lexicons and pulled roots, skips mapped/knownValues, tracks requiredBy, and verifies with --frozen', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					followRefs: true,
					sources: [
						{
							type: 'atproto',
							mode: 'nsids',
							nsids: ['org.dep.root'],
						},
					],
				},
				generate: {
					outdir: 'src/lexicons/',
					mappings: [{ nsid: ['com.atproto.*'], imports: '@atcute/atproto' }],
				},
			};\n`,
		);

		// owned lexicon references org.dep.shared, com.atproto.repo.strongRef (mapped -> skipped), and a knownValues token (soft -> skipped)
		await writeJson(
			path.join(root, 'lexicons-src/owned.json'),
			makeDoc('com.owned.record', {
				shared: { type: 'ref', ref: 'org.dep.shared' },
				strong: { type: 'ref', ref: 'com.atproto.repo.strongRef' },
				kind: { type: 'string', knownValues: ['org.soft.token#ignored'] },
			}),
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			[
				'org.dep.root',
				{
					doc: makeDoc('org.dep.root', {
						shared: { type: 'ref', ref: 'org.dep.shared' },
					}),
					recordCid: 'bafyreiroot',
				},
			],
			[
				'org.dep.shared',
				{
					doc: makeDoc('org.dep.shared', {
						leaf: { type: 'ref', ref: 'org.dep.leaf' },
					}),
					recordCid: 'bafyreishared',
				},
			],
			[
				'org.dep.leaf',
				{
					doc: makeDoc('org.dep.leaf', { label: { type: 'string' } }),
					recordCid: 'bafyreileaf',
				},
			],
		]);

		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const pulled = await runPull({ cwd: root });
		expect(pulled.ok).toBe(true);
		expect(pulled.result?.added).toEqual(['org.dep.leaf', 'org.dep.root', 'org.dep.shared']);

		const lock = await readLockfile(root);
		expect(lock.lockfile?.dependencies['org.dep.root']?.requiredBy).toBeUndefined();
		expect(lock.lockfile?.dependencies['org.dep.shared']?.requiredBy).toEqual([
			'com.owned.record',
			'org.dep.root',
		]);
		expect(lock.lockfile?.dependencies['org.dep.leaf']?.requiredBy).toEqual(['org.dep.shared']);
		// mapped & soft refs must not be pulled
		expect(lock.lockfile?.dependencies['com.atproto.repo.strongRef']).toBeUndefined();
		expect(lock.lockfile?.dependencies['org.soft.token']).toBeUndefined();

		// --frozen verifies transitive closure offline
		const frozen = await runPull({ cwd: root, frozen: true });
		expect(frozen.ok).toBe(true);
		expect(frozen.exitCode).toBe(EXIT_OK);

		// adding a new unresolved transitive ref in owned lexicon is caught offline by --frozen!
		await writeJson(
			path.join(root, 'lexicons-src/owned.json'),
			makeDoc('com.owned.record', {
				shared: { type: 'ref', ref: 'org.dep.shared' },
				missing: { type: 'ref', ref: 'org.dep.missing' },
			}),
		);

		const frozenDrift = await runPull({ cwd: root, frozen: true });
		expect(frozenDrift.ok).toBe(false);
		expect(frozenDrift.exitCode).toBe(EXIT_DRIFT);
		expect(
			frozenDrift.diagnostics.some(
				(d) => d.code === 'lockfile_missing_entry' && d.message.includes('com.owned.record'),
			),
		).toBe(true);

		// pulling when org.dep.missing cannot be resolved names the referencing document in diagnostics
		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const failedTransitive = await runPull({ cwd: root });
		expect(failedTransitive.ok).toBe(false);
		expect(
			failedTransitive.diagnostics.some(
				(d) =>
					d.code === 'pull_transitive_ref_error' &&
					d.message.includes('org.dep.missing') &&
					d.message.includes('com.owned.record'),
			),
		).toBe(true);
	});

	it('resolves external ATProto refs referenced by a git source when dependencies.followRefs is true', async () => {
		const remote = await createLocalGitRepo({
			'lexicons/com/gitrepo/post.json': makeDoc('com.gitrepo.post', {
				ext: { type: 'ref', ref: 'org.external.tag' },
			}),
		});

		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					followRefs: true,
					sources: [
						{
							type: 'git',
							remote: ${JSON.stringify(remote.dir)},
							pattern: ['lexicons/**/*.json'],
						},
					],
				},
			};\n`,
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			['org.external.tag', { doc: makeDoc('org.external.tag'), recordCid: 'bafyreitag' }],
		]);

		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const pulled = await runPull({ cwd: root });
		expect(pulled.ok).toBe(true);
		expect(pulled.result?.added).toEqual(['com.gitrepo.post', 'org.external.tag']);

		const lock = await readLockfile(root);
		expect(lock.lockfile?.dependencies['com.gitrepo.post']?.type).toBe('git');
		expect(lock.lockfile?.dependencies['org.external.tag']).toMatchObject({
			type: 'atproto',
			requiredBy: ['com.gitrepo.post'],
		});

		const frozen = await runPull({ cwd: root, frozen: true });
		expect(frozen.ok).toBe(true);
		expect(frozen.exitCode).toBe(EXIT_OK);
	});

	it('supports followRefs: true with owned lexicons alone and no explicit sources', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					followRefs: true,
				},
			};\n`,
		);

		await writeJson(
			path.join(root, 'lexicons-src/app.json'),
			makeDoc('com.app.record', {
				location: { type: 'ref', ref: 'community.lexicon.location.geo' },
			}),
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			[
				'community.lexicon.location.geo',
				{ doc: makeDoc('community.lexicon.location.geo'), recordCid: 'bafyreigeo' },
			],
		]);

		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const pulled = await runPull({ cwd: root });
		expect(pulled.ok).toBe(true);
		expect(pulled.result?.added).toEqual(['community.lexicon.location.geo']);

		const lock = await readLockfile(root);
		expect(lock.lockfile?.dependencies['community.lexicon.location.geo']).toMatchObject({
			type: 'atproto',
			requiredBy: ['com.app.record'],
		});

		const frozen = await runPull({ cwd: root, frozen: true });
		expect(frozen.ok).toBe(true);
		expect(frozen.exitCode).toBe(EXIT_OK);
	});

	it('surfaces import_resolve_error when generate.imports fails under followRefs in sync and --frozen', async () => {
		const root = await createTempDir();
		await writeJson(
			path.join(root, 'lexicons-src/app.json'),
			makeDoc('com.app.record', {
				ref: { type: 'ref', ref: 'com.atproto.repo.strongRef' },
			}),
		);
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					followRefs: true,
				},
				generate: {
					outdir: 'src/lexicons/',
					imports: ['@atcute/does-not-exist-pkg'],
				},
			};\n`,
		);

		const calls: Nsid[] = [];
		mockAtprotoResolvers = createMockAtprotoResolvers(new Map(), { calls });

		const pulled = await runPull({ cwd: root });
		expect(pulled.ok).toBe(false);
		expect(pulled.exitCode).toBe(EXIT_ERROR);
		expect(pulled.diagnostics.some((d) => d.code === 'import_resolve_error')).toBe(true);
		expect(calls).toEqual([]);
		await expect(fs.access(path.join(root, LOCKFILE_FILENAME))).rejects.toThrow();

		await writeJson(path.join(root, LOCKFILE_FILENAME), { version: 1, dependencies: {} });
		const frozen = await runPull({ cwd: root, frozen: true });
		expect(frozen.ok).toBe(false);
		expect(frozen.exitCode).toBe(EXIT_ERROR);
		expect(frozen.diagnostics.some((d) => d.code === 'import_resolve_error')).toBe(true);
	});
});

describe('selective --update preservation and unmanaged file hints', () => {
	it('preserves non-matching git entries during selective --update even when removed upstream', async () => {
		const remote = await createLocalGitRepo({
			'lexicons/com/example/a.json': makeDoc('com.example.a', { text: { type: 'string', maxLength: 10 } }),
			'lexicons/com/example/b.json': makeDoc('com.example.b', { text: { type: 'string', maxLength: 20 } }),
		});

		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{
							type: 'git',
							remote: ${JSON.stringify(remote.dir)},
							pattern: ['lexicons/**/*.json'],
						},
					],
				},
			};\n`,
		);

		const initial = await runPull({ cwd: root });
		expect(initial.ok).toBe(true);
		expect(initial.result?.added).toEqual(['com.example.a', 'com.example.b']);

		// upstream updates `a` and deletes `b`
		await fs.rm(path.join(remote.dir, 'lexicons/com/example/b.json'));
		await commitToLocalGitRepo(
			remote.dir,
			{
				'lexicons/com/example/a.json': makeDoc('com.example.a', { text: { type: 'string', maxLength: 50 } }),
			},
			'update a and remove b',
		);

		const selective = await runPull({ cwd: root, update: true, patterns: ['com.example.a'] });
		expect(selective.ok).toBe(true);
		expect(selective.result?.updated).toEqual(['com.example.a']);
		expect(selective.result?.unchanged).toEqual(['com.example.b']);
		expect(selective.result?.removed).toEqual([]);

		// b remains intact on disk and in lockfile
		const lock = await readLockfile(root);
		expect(Object.keys(lock.lockfile?.dependencies ?? {})).toEqual(['com.example.a', 'com.example.b']);
		await expect(fs.access(path.join(root, 'lexicons-vendor/com/example/b.json'))).resolves.toBeUndefined();
	});

	it('preserves non-matching authority entries during selective --update even when unpublished upstream', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					clean: true,
					sources: [
						{
							type: 'atproto',
							mode: 'authority',
							authority: ${JSON.stringify(SAMPLE_DID)},
						},
					],
				},
			};\n`,
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			[
				'com.example.a',
				{ doc: makeDoc('com.example.a', { text: { type: 'string', maxLength: 10 } }), recordCid: 'bafya1' },
			],
			[
				'com.example.b',
				{ doc: makeDoc('com.example.b', { text: { type: 'string', maxLength: 20 } }), recordCid: 'bafyb1' },
			],
		]);

		mockAtprotoResolvers = createMockAtprotoResolvers(records);
		const initial = await runPull({ cwd: root });
		expect(initial.ok).toBe(true);
		expect(initial.result?.added).toEqual(['com.example.a', 'com.example.b']);

		// upstream updates `a` and removes `b`
		records.set('com.example.a', {
			doc: makeDoc('com.example.a', { text: { type: 'string', maxLength: 50 } }),
			recordCid: 'bafya2',
		});
		records.delete('com.example.b');

		const selective = await runPull({ cwd: root, update: true, patterns: ['com.example.a'] });
		expect(selective.ok).toBe(true);
		expect(selective.result?.updated).toEqual(['com.example.a']);
		expect(selective.result?.unchanged).toEqual(['com.example.b']);
		expect(selective.result?.removed).toEqual([]);

		const lock = await readLockfile(root);
		expect(Object.keys(lock.lockfile?.dependencies ?? {})).toEqual(['com.example.a', 'com.example.b']);
	});

	it('tailors lockfile_unmanaged_file hint based on dependencies.clean', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['com.example.a'] }],
				},
			};\n`,
		);

		const records = new Map<Nsid, { doc: LexiconDoc; recordCid: string }>([
			['com.example.a', { doc: makeDoc('com.example.a'), recordCid: 'bafya1' }],
		]);
		mockAtprotoResolvers = createMockAtprotoResolvers(records);

		const pulled = await runPull({ cwd: root });
		expect(pulled.ok).toBe(true);

		await writeJson(path.join(root, 'lexicons-vendor/com/example/stray.json'), makeDoc('com.example.stray'));

		const frozenNoClean = await runPull({ cwd: root, frozen: true });
		expect(frozenNoClean.exitCode).toBe(EXIT_DRIFT);
		const diag = frozenNoClean.diagnostics.find((d) => d.code === 'lockfile_unmanaged_file');
		expect(diag?.hint).toContain('dependencies.clean: true');
	});
});

describe('runPull argument validation and CLI --frozen exit code', () => {
	it('rejects conflicting --frozen and --update flags or patterns without --update', async () => {
		const conflict = await runPull({ frozen: true, update: true });
		expect(conflict.ok).toBe(false);
		expect(conflict.exitCode).toBe(EXIT_ERROR);
		expect(conflict.diagnostics[0]?.code).toBe('invalid_arguments');

		const strayPatterns = await runPull({ patterns: ['com.example.*'] });
		expect(strayPatterns.ok).toBe(false);
		expect(strayPatterns.exitCode).toBe(EXIT_ERROR);
		expect(strayPatterns.diagnostics[0]?.code).toBe('invalid_arguments');
	});

	it('exits with code 2 from CLI when --frozen finds missing lockfile', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['com.example.foo'] }],
				},
			};\n`,
		);

		const cliPath = path.resolve(import.meta.dirname, '../../cli.mjs');
		let exitCode: number | undefined;
		let stdout = '';
		try {
			await execFileAsync(process.execPath, [cliPath, 'pull', '--frozen', '--json'], { cwd: root });
			exitCode = 0;
		} catch (err) {
			if (typeof err === 'object' && err !== null) {
				if ('code' in err && typeof err.code === 'number') {
					exitCode = err.code;
				}
				if ('stdout' in err && typeof err.stdout === 'string') {
					stdout = err.stdout;
				}
			}
		}

		expect(exitCode).toBe(EXIT_DRIFT);
		const payload = JSON.parse(stdout);
		expect(payload.ok).toBe(false);
		expect(payload.exitCode).toBe(EXIT_DRIFT);
		expect(payload.diagnostics.some((d: { code: string }) => d.code === 'lockfile_missing')).toBe(true);
		expect(LOCKFILE_FILENAME).toBe('lex.lock.json');
	});
});
