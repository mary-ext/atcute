import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import { runCheck } from './check.ts';
import { runExport } from './export.ts';
import { runGenerate } from './generate.ts';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lex-cli-cmd-test-'));
	tempDirs.push(dir);
	return dir;
};

const writeJson = async (filepath: string, value: unknown): Promise<void> => {
	await fs.mkdir(path.dirname(filepath), { recursive: true });
	await fs.writeFile(filepath, JSON.stringify(value, null, 2) + '\n');
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe('runCheck', () => {
	it('validates owned lexicons, vendored dependencies, and external mappings', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs'] }],
				},
				generate: {
					outdir: 'src/lexicons/',
					mappings: [{ nsid: ['com.atproto.*'], imports: '@atcute/atproto' }],
				},
			};\n`,
		);

		await writeJson(path.join(root, 'lexicons-src/post.json'), {
			lexicon: 1,
			id: 'com.example.post',
			defs: {
				main: {
					type: 'record',
					key: 'tid',
					record: {
						type: 'object',
						required: ['text'],
						properties: {
							text: { type: 'string', knownValues: ['app.bsky.actor.defs#softToken'] },
							ref: { type: 'ref', ref: 'com.atproto.repo.strongRef' },
							dep: { type: 'ref', ref: 'org.other.defs#tag' },
						},
					},
				},
			},
		});

		await writeJson(path.join(root, 'lexicons-vendor/org/other/defs.json'), {
			lexicon: 1,
			id: 'org.other.defs',
			defs: {
				tag: {
					type: 'object',
					properties: {
						name: { type: 'string' },
					},
				},
			},
		});

		const outcome = await runCheck({ cwd: root });
		expect(outcome.ok).toBe(true);
		expect(outcome.exitCode).toBe(0);
		expect(outcome.diagnostics).toEqual([]);
		expect(outcome.result).toEqual({
			ownedCount: 1,
			dependencyCount: 1,
			checkedRefsCount: 2,
		});
	});

	it('collects all errors across bad files, duplicates, and unresolved refs without aborting early', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs'] }],
				},
			};\n`,
		);

		// 1. invalid JSON
		await fs.mkdir(path.join(root, 'lexicons-src'), { recursive: true });
		await fs.writeFile(path.join(root, 'lexicons-src/01-broken.json'), '{ not json');

		// 2. invalid schema
		await writeJson(path.join(root, 'lexicons-src/02-bad-schema.json'), {
			lexicon: 1,
			id: 'not-an-nsid',
			defs: {},
		});

		// 3. valid doc with unresolved external ref AND unresolved local target def
		await writeJson(path.join(root, 'lexicons-src/03-bad-refs.json'), {
			lexicon: 1,
			id: 'com.example.badRefs',
			defs: {
				main: {
					type: 'object',
					properties: {
						missingNs: { type: 'ref', ref: 'com.missing.thing' },
						missingDef: { type: 'ref', ref: 'org.other.defs#doesNotExist' },
					},
				},
			},
		});

		// 4. duplicate NSID between owned and dependency
		await writeJson(path.join(root, 'lexicons-src/04-dup.json'), {
			lexicon: 1,
			id: 'org.other.dup',
			defs: { main: { type: 'object', properties: {} } },
		});

		await writeJson(path.join(root, 'lexicons-vendor/org/other/defs.json'), {
			lexicon: 1,
			id: 'org.other.defs',
			defs: { known: { type: 'string' } },
		});

		await writeJson(path.join(root, 'lexicons-vendor/org/other/dup.json'), {
			lexicon: 1,
			id: 'org.other.dup',
			defs: { main: { type: 'object', properties: {} } },
		});

		const outcome = await runCheck({ cwd: root });
		expect(outcome.ok).toBe(false);
		expect(outcome.exitCode).toBe(1);

		const codes = new Set(outcome.diagnostics.map((d) => d.code));
		expect(codes.has('lexicon_json_error')).toBe(true);
		expect(codes.has('lexicon_schema_invalid')).toBe(true);
		expect(codes.has('lexicon_duplicate')).toBe(true);
		expect(codes.has('unresolved_ref')).toBe(true);
		expect(codes.has('unresolved_def')).toBe(true);
	});

	it('deduplicates files matched by overlapping glob patterns', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons/**/*.json', 'lexicons/com/**/*.json'],
			};\n`,
		);

		await writeJson(path.join(root, 'lexicons/com/example/item.json'), {
			lexicon: 1,
			id: 'com.example.item',
			defs: { main: { type: 'object', properties: {} } },
		});

		const outcome = await runCheck({ cwd: root });
		expect(outcome.ok).toBe(true);
		expect(outcome.diagnostics).toEqual([]);
		expect(outcome.result?.ownedCount).toBe(1);
	});

	it('loads, checks, exports, and generates from TS builder files', async () => {
		const root = await createTempDir();
		const builderUrl = new URL('../../../lexicon-doc/dist/builder.js', import.meta.url).href;

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.ts'],
				export: { outdir: 'lexicons/', clean: true },
				generate: { outdir: 'src/lexicons/', clean: true },
			};\n`,
		);

		await fs.mkdir(path.join(root, 'lexicons-src'), { recursive: true });
		await fs.writeFile(
			path.join(root, 'lexicons-src/greeting.ts'),
			`import { document, object, required, string } from ${JSON.stringify(builderUrl)};

export default document({
	id: 'com.example.greeting',
	defs: {
		main: object({
			properties: {
				message: required(string({ maxLength: 120 })),
			},
		}),
	},
});
`,
		);

		const checkOutcome = await runCheck({ cwd: root });
		expect(checkOutcome.ok).toBe(true);
		expect(checkOutcome.result?.ownedCount).toBe(1);

		const exportOutcome = await runExport({ cwd: root });
		expect(exportOutcome.ok).toBe(true);
		expect(exportOutcome.result?.filesWritten).toBe(1);
		const exportedJson = JSON.parse(
			await fs.readFile(path.join(root, 'lexicons/com/example/greeting.json'), 'utf8'),
		);
		expect(exportedJson.id).toBe('com.example.greeting');

		const generateOutcome = await runGenerate({ cwd: root });
		expect(generateOutcome.ok).toBe(true);
		expect(generateOutcome.result?.lexiconCount).toBe(1);
		const generatedTs = await fs.readFile(
			path.join(root, 'src/lexicons/types/com/example/greeting.ts'),
			'utf8',
		);
		expect(generatedTs).toContain('mainSchema');

		// editing the TS builder in-process must bust Node's ESM cache on subsequent runs
		await fs.writeFile(
			path.join(root, 'lexicons-src/greeting.ts'),
			`import { document, object, required, string } from ${JSON.stringify(builderUrl)};

export default document({
	id: 'com.example.greeting',
	defs: {
		main: object({
			properties: {
				message: required(string({ maxLength: 2400 })),
			},
		}),
	},
});
`,
		);
		const reExport = await runExport({ cwd: root });
		expect(reExport.ok).toBe(true);
		const updatedJson = JSON.parse(
			await fs.readFile(path.join(root, 'lexicons/com/example/greeting.json'), 'utf8'),
		);
		expect(updatedJson.defs.main.properties.message.maxLength).toBe(2400);
	});
});

describe('runExport', () => {
	it('exports only owned lexicons with canonical key and array ordering even when dependencies are absent', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs'] }],
				},
				export: {
					outdir: 'exported/',
					clean: true,
				},
			};\n`,
		);

		// deliberately unsorted keys and set-like arrays
		await writeJson(path.join(root, 'lexicons-src/item.json'), {
			defs: {
				main: {
					properties: {
						status: {
							enum: ['zebra', 'alpha', 'middle'],
							type: 'string',
						},
					},
					required: ['status'],
					type: 'object',
				},
			},
			lexicon: 1,
			id: 'com.example.item',
		});

		const outcome = await runExport({ cwd: root });
		expect(outcome.ok).toBe(true);
		expect(outcome.exitCode).toBe(0);
		expect(outcome.result?.filesWritten).toBe(1);

		const exportedPath = path.join(root, 'exported/com/example/item.json');
		const content = await fs.readFile(exportedPath, 'utf8');
		const parsed = JSON.parse(content);

		// DAG-CBOR key order: shorter keys first ("id" < "defs" < "lexicon")
		expect(Object.keys(parsed)).toEqual(['id', 'defs', 'lexicon']);
		expect(parsed.defs.main.properties.status.enum).toEqual(['alpha', 'middle', 'zebra']);
	});
});

describe('runGenerate', () => {
	it('generates owned + unmapped dependencies while skipping dependencies covered by external mappings', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs', 'com.atproto.repo.strongRef'] }],
				},
				generate: {
					outdir: 'src/lexicons/',
					mappings: [{ nsid: ['com.atproto.*'], imports: '@atcute/atproto' }],
					clean: true,
				},
			};\n`,
		);

		await writeJson(path.join(root, 'lexicons-src/post.json'), {
			lexicon: 1,
			id: 'com.example.post',
			defs: {
				main: {
					type: 'object',
					properties: {
						ref: { type: 'ref', ref: 'com.atproto.repo.strongRef' },
						dep: { type: 'ref', ref: 'org.other.defs#tag' },
					},
				},
			},
		});

		await writeJson(path.join(root, 'lexicons-vendor/org/other/defs.json'), {
			lexicon: 1,
			id: 'org.other.defs',
			defs: { tag: { type: 'string' } },
		});

		// vendored copy that is ALSO covered by external mapping `com.atproto.*`
		await writeJson(path.join(root, 'lexicons-vendor/com/atproto/repo/strongRef.json'), {
			lexicon: 1,
			id: 'com.atproto.repo.strongRef',
			defs: {
				main: {
					type: 'object',
					required: ['uri', 'cid'],
					properties: { uri: { type: 'string' }, cid: { type: 'string' } },
				},
			},
		});

		const outcome = await runGenerate({ cwd: root });
		expect(outcome.ok).toBe(true);
		expect(outcome.exitCode).toBe(0);
		// only com.example.post and org.other.defs should be generated (not com.atproto.repo.strongRef)
		expect(outcome.result?.lexiconCount).toBe(2);

		const postTs = await fs.readFile(path.join(root, 'src/lexicons/types/com/example/post.ts'), 'utf8');
		expect(postTs).toContain(`@atcute/atproto`);
		await expect(
			fs.access(path.join(root, 'src/lexicons/types/com/atproto/repo/strongRef.ts')),
		).rejects.toThrow();
	});

	it('does not clean outdir when unresolved reference diagnostics fail codegen', async () => {
		const root = await createTempDir();

		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default {
				lexicons: ['lexicons-src/**/*.json'],
				generate: {
					outdir: 'src/lexicons/',
					clean: true,
				},
			};\n`,
		);

		await writeJson(path.join(root, 'lexicons-src/broken.json'), {
			lexicon: 1,
			id: 'com.example.broken',
			defs: {
				main: {
					type: 'object',
					properties: {
						missing: { type: 'ref', ref: 'com.missing.schema' },
					},
				},
			},
		});

		const sentinel = path.join(root, 'src/lexicons/keep-me.txt');
		await fs.mkdir(path.dirname(sentinel), { recursive: true });
		await fs.writeFile(sentinel, 'intact');

		const outcome = await runGenerate({ cwd: root });
		expect(outcome.ok).toBe(false);
		expect(outcome.exitCode).toBe(1);
		expect(outcome.diagnostics.some((d) => d.code === 'unresolved_ref')).toBe(true);
		expect(await fs.readFile(sentinel, 'utf8')).toBe('intact');
	});
});

describe('CLI --json boundary', () => {
	it('emits structured JSON and exits with code 1 on legacy config', async () => {
		const root = await createTempDir();
		await fs.writeFile(
			path.join(root, 'lex.config.js'),
			`export default { pull: { outdir: 'lexicons/', sources: [] } };\n`,
		);

		const cliPath = path.resolve(import.meta.dirname, '../../cli.mjs');

		let stdout = '';
		let exitCode: number | undefined;
		try {
			await execFileAsync(process.execPath, [cliPath, 'check', '--json'], { cwd: root });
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

		expect(exitCode).toBe(1);
		const payload = JSON.parse(stdout);
		expect(payload.ok).toBe(false);
		expect(payload.exitCode).toBe(1);
		expect(payload.diagnostics.some((d: { code: string }) => d.code === 'config_legacy_field')).toBe(true);
	});
});
