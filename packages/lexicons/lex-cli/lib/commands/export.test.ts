import { describe, expect, it } from 'vitest';

import { createProject } from '../_test-util/project.ts';

import { runExport } from './export.ts';

// projects in tests can't resolve packages
const BUILDER_URL = new URL('../../../lexicon-doc/lib/builder.ts', import.meta.url).href;

const greetingSource = (maxLength: number) => `
	import { document, object, required, string } from ${JSON.stringify(BUILDER_URL)};

	const maxLength: number = ${maxLength};

	export default document({
		id: 'com.example.greeting',
		defs: { main: object({ properties: { message: required(string({ maxLength })) } }) },
	});
`;

describe('runExport()', () => {
	it('exports only owned lexicons, in canonical order, without needing dependencies', async () => {
		await using project = await createProject(
			{
				lexicons: ['lexicons-src/**/*.json'],
				dependencies: {
					outdir: 'lexicons-vendor/',
					sources: [{ type: 'atproto', mode: 'nsids', nsids: ['org.other.defs'] }],
				},
				export: { outdir: 'exported/', clean: true },
			},
			{
				'lexicons-src/item.json': {
					defs: {
						main: {
							properties: { status: { enum: ['zebra', 'alpha', 'middle'], type: 'string' } },
							required: ['status'],
							type: 'object',
						},
					},
					lexicon: 1,
					id: 'com.example.item',
				},
				'exported/stale.json': {},
			},
		);

		expect(await runExport({ cwd: project.root })).toMatchObject({
			ok: true,
			exitCode: 0,
			result: { filesWritten: 1 },
		});

		const exported = await project.readJson('exported/com/example/item.json');
		// shorter keys come first in DAG-CBOR
		expect(Object.keys(exported)).toEqual(['id', 'defs', 'lexicon']);
		expect(exported.defs.main.properties.status.enum).toEqual(['alpha', 'middle', 'zebra']);
		expect(await project.exists('exported/stale.json')).toBe(false);
	});

	it('builds TypeScript definitions, noticing when they change', async () => {
		await using project = await createProject({
			lexicons: ['lexicons-src/**/*.ts'],
			export: { outdir: 'lexicons/' },
		});

		// Node.js caches modules, and it's all the same process
		for (const maxLength of [120, 2400]) {
			await project.write('lexicons-src/greeting.ts', greetingSource(maxLength));

			expect(await runExport({ cwd: project.root })).toMatchObject({ ok: true, diagnostics: [] });
			expect(await project.readJson('lexicons/com/example/greeting.json')).toEqual({
				lexicon: 1,
				id: 'com.example.greeting',
				defs: {
					main: {
						type: 'object',
						required: ['message'],
						properties: { message: { type: 'string', maxLength } },
					},
				},
			});
		}
	});

	it('reports modules which do not export a document', async () => {
		await using project = await createProject(
			{ lexicons: ['lexicons-src/**/*.ts'], export: { outdir: 'lexicons/' } },
			{ 'lexicons-src/a.ts': 'export default 1;', 'lexicons-src/b.ts': `throw new Error('oops');` },
		);

		const outcome = await runExport({ cwd: project.root });
		expect(outcome.ok).toBe(false);
		expect(outcome.diagnostics).toEqual([
			expect.objectContaining({
				code: 'lexicon_module_error',
				message: expect.stringContaining('not a valid LexDocumentBuilder'),
				location: { file: 'lexicons-src/a.ts' },
			}),
			expect.objectContaining({
				code: 'lexicon_module_error',
				message: expect.stringContaining('oops'),
				location: { file: 'lexicons-src/b.ts' },
			}),
		]);
	});
});
