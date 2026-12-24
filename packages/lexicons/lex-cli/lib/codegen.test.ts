import type { LexDefinableField, LexObject, LexUserType, LexiconDoc } from '@atcute/lexicon-doc';
import { RecordValidator } from '@atcute/lexicon-doc/validations';
import type { Nsid } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';

import { beforeAll, describe, expect, it } from 'vitest';

import { createProject } from './_test-util/project.ts';
import { type ImportMapping, generateLexiconApi } from './codegen.ts';

const NSID = 'com.example.record';
const CID = 'bafyreihvzsz6wxhv5idsmsjfbx5jdmfrqx3h4oqw2vvxpwzcdpavqzkp4m';

const generate = (documents: LexiconDoc[], mappings: ImportMapping[] = []): Map<string, string> => {
	const files = generateLexiconApi({ documents, mappings, modules: { importSuffix: '.ts' } });
	return new Map(Array.from(files, ({ filename, code }) => [filename, code]));
};

/** generates code for the documents and imports it */
const load = async (documents: LexiconDoc[]): Promise<Record<string, any>> => {
	await using project = await createProject(undefined, Object.fromEntries(generate(documents)));
	return await import(/* @vite-ignore */ `${project.root}/index.ts`);
};

const createRecordDoc = (
	record: Omit<LexObject, 'type'>,
	defs: Record<string, LexUserType> = {},
): LexiconDoc => ({
	lexicon: 1,
	id: NSID,
	defs: { main: { type: 'record', key: 'any', record: { type: 'object', ...record } }, ...defs },
});

const summarize = (result: v.ValidationResult<unknown>) => {
	return result.ok ? { value: result.value } : { issues: result.issues };
};

/** loads a schema, returning a function which asserts that it agrees with `RecordValidator` on some records */
const loadComparison = async (document: LexiconDoc): Promise<(records: object[]) => boolean[]> => {
	const schema: v.BaseSchema = (await load([document])).ComExampleRecord.mainSchema;
	// nests the record to use the same paths
	const generated = v.object({ key: v.nullable(v.string()), object: schema });
	const validator = new RecordValidator({ [NSID]: document }, NSID);

	return (records) => {
		return records.map((fields) => {
			const input = { key: null, object: { $type: NSID, ...fields } };
			const expected = validator.try(input, { strict: true });

			expect(summarize(v.safeParse(generated, input, { strict: true }))).toEqual(summarize(expected));
			return expected.ok;
		});
	};
};

describe('generateLexiconApi()', () => {
	describe('fields which behave like RecordValidator', () => {
		const FIELDS: [name: string, spec: LexDefinableField, valid: unknown[], invalid: unknown[]][] = [
			['boolean', { type: 'boolean' }, [true], [1]],
			['constant boolean', { type: 'boolean', const: false }, [false], [true]],
			['integer', { type: 'integer' }, [-1, 0, 1], [1.5]],
			['constant integer', { type: 'integer', const: 5 }, [5], [6]],
			['integer enum', { type: 'integer', enum: [2, 0, 1] }, [0, 1, 2], [3]],
			['integer with bounds', { type: 'integer', minimum: 1, maximum: 5 }, [1, 5], [0, 6]],
			['integer with a minimum', { type: 'integer', minimum: 1 }, [1, 1000], [0]],
			['integer with a maximum', { type: 'integer', maximum: 5 }, [-10, 0, 5], [6]],
			['integer with a minimum of 0', { type: 'integer', minimum: 0 }, [0, 1000], [-1]],
			['integer with a negative minimum', { type: 'integer', minimum: -5 }, [-5, 0], [-6]],
			['integer enum with negatives', { type: 'integer', enum: [-1, 0, 1] }, [-1, 1], [-2]],
			['string', { type: 'string' }, ['', 'a'], [1]],
			['constant string', { type: 'string', const: 'a' }, ['a'], ['b']],
			['string enum', { type: 'string', enum: ['b', 'a'] }, ['a', 'b'], ['c']],
			['string with known values', { type: 'string', knownValues: ['a'] }, ['a', 'b'], [1]],
			['string with length', { type: 'string', minLength: 1, maxLength: 2 }, ['a', 'aa'], ['', 'aaa']],
			['string with a minimum length', { type: 'string', minLength: 1 }, ['a'], ['']],
			['string with graphemes', { type: 'string', minGraphemes: 1, maxGraphemes: 2 }, ['👨‍👩‍👧‍👦'], ['', 'aaa']],
			['string with minimum graphemes', { type: 'string', minGraphemes: 2 }, ['aa'], ['👨‍👩‍👧‍👦']],
			[
				'bytes with size',
				{ type: 'bytes', minLength: 1, maxLength: 2 },
				[{ $bytes: 'YQ' }],
				[{ $bytes: '' }, { $bytes: 'YWFh' }],
			],
			['bytes with a minimum size', { type: 'bytes', minLength: 1 }, [{ $bytes: 'YQ' }], [{ $bytes: '' }]],
			['cid-link', { type: 'cid-link' }, [{ $link: CID }], [CID]],
			['unknown', { type: 'unknown' }, [{ a: 1 }], [1]],
			[
				'blob',
				{ type: 'blob', accept: ['image/png', 'image/*', 'text/plain'], maxSize: 10 },
				[
					{ $type: 'blob', ref: { $link: CID }, mimeType: 'image/gif', size: 10 },
					{ $type: 'blob', ref: { $link: CID }, mimeType: 'text/plain', size: 10 },
				],
				[
					{ $type: 'blob', ref: { $link: CID }, mimeType: 'video/mp4', size: 10 },
					{ $type: 'blob', ref: { $link: CID }, mimeType: 'image/png', size: 11 },
				],
			],
			[
				'array with length',
				{ type: 'array', items: { type: 'integer', minimum: 1 }, minLength: 1, maxLength: 2 },
				[[1], [1, 2]],
				[[], [1, 2, 3], [0]],
			],
			[
				'array with a minimum length',
				{ type: 'array', items: { type: 'string' }, minLength: 1 },
				[['a']],
				[[]],
			],
		];

		let compare: (records: object[]) => boolean[];

		beforeAll(async () => {
			// importing generated code is slow, so all of the fields share a single record
			compare = await loadComparison(
				createRecordDoc({
					properties: Object.fromEntries(FIELDS.map(([_name, spec], idx) => [`field${idx}`, spec])),
				}),
			);
		});

		it.each(
			FIELDS.map(([name, _spec, valid, invalid], idx) => ({ name, valid, invalid, field: `field${idx}` })),
		)('$name', ({ valid, invalid, field }) => {
			expect(compare(valid.map((value) => ({ [field]: value })))).toEqual(valid.map(() => true));
			expect(compare(invalid.map((value) => ({ [field]: value })))).toEqual(invalid.map(() => false));
		});
	});

	it('generates every string format', async () => {
		const formats = {
			'at-identifier': 'alice.test',
			'at-uri': 'at://alice.test',
			cid: CID,
			datetime: '2024-01-01T00:00:00.000Z',
			did: 'did:web:alice.test',
			handle: 'alice.test',
			language: 'en',
			nsid: 'com.example.foo',
			'record-key': 'self',
			'space-ref': 'at:space/did:web:alice.test/com.example.group/self',
			tid: '3m6bkzurm4c7w',
			uri: 'https://example.com',
		} satisfies Record<v.StringFormat, string>;
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by the `satisfies` above
		const names = Object.keys(formats) as v.StringFormat[];

		const document = createRecordDoc({
			properties: Object.fromEntries(
				names.map((format) => [format.replace('-', '_'), { type: 'string', format }]),
			),
		});

		expect(
			(await loadComparison(document))([
				Object.fromEntries(names.map((format) => [format.replace('-', '_'), formats[format]])),
				...names.map((format) => ({ [format.replace('-', '_')]: 'not valid' })),
			]),
		).toEqual([true, ...names.map(() => false)]);
	});

	it('generates required, nullable and default values', async () => {
		const document = createRecordDoc({
			required: ['required', 'requiredNullable'],
			nullable: ['requiredNullable', 'nullable', 'nullableDefault', 'nullableFalse'],
			properties: {
				optional: { type: 'string' },
				required: { type: 'string' },
				requiredNullable: { type: 'string' },
				nullable: { type: 'string' },
				default: { type: 'string', default: 'a' },
				nullableDefault: { type: 'integer', minimum: 1, default: 5 },
				nullableFalse: { type: 'boolean', default: false },
			},
		});

		expect(
			(await loadComparison(document))([
				{ required: 'a', requiredNullable: null },
				{ required: 'a', requiredNullable: 'a', nullable: null, nullableDefault: null, nullableFalse: null },
				{ required: 'a', requiredNullable: 'a', nullable: 'a', nullableDefault: 1, nullableFalse: true },
				{},
				{ required: null, requiredNullable: null },
				{ required: 'a', requiredNullable: null, optional: null },
				{ required: 'a', requiredNullable: null, default: null },
				{ required: 'a', requiredNullable: null, nullableDefault: 0 },
			]),
		).toEqual([true, true, true, false, false, false, false, false]);
	});

	it('generates references', async () => {
		const document = createRecordDoc(
			{
				properties: {
					node: { type: 'ref', ref: '#node' },
					nodes: { type: 'array', items: { type: 'ref', ref: `${NSID}#node` } },
					open: { type: 'union', refs: ['#node'] },
					closed: { type: 'array', items: { type: 'union', refs: ['#leafName', '#node'], closed: true } },
					token: { type: 'ref', ref: '#token' },
				},
			},
			{
				node: { type: 'object', properties: { next: { type: 'ref', ref: '#node' } } },
				leafName: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
				token: { type: 'string', maxLength: 1 },
			},
		);

		expect(
			(await loadComparison(document))([
				{ node: { next: { next: {} } }, nodes: [{}, { next: {} }], token: 'a' },
				{ open: { $type: `${NSID}#node` }, closed: [{ $type: `${NSID}#leafName`, a: 'a' }] },
				{ open: { $type: `${NSID}#other` } },
				{ node: { next: { next: 1 } } },
				{ nodes: [{}, 1] },
				{ open: {} },
				{ closed: [{ $type: `${NSID}#other` }] },
				{ closed: [{ $type: `${NSID}#leafName` }] },
				{ token: 'aa' },
			]),
		).toEqual([true, true, true, false, false, false, false, false, false]);
	});

	it('generates XRPC definitions', async () => {
		const view: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.defs',
			defs: {
				view: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
				foo: { type: 'token' },
			},
		};
		const api = await load([
			view,
			{
				lexicon: 1,
				id: 'com.example.getView',
				defs: {
					main: {
						type: 'query',
						parameters: {
							type: 'params',
							required: ['ids'],
							properties: {
								ids: { type: 'array', items: { type: 'string' } },
								limit: { type: 'integer', default: 50, minimum: 1 },
							},
						},
						output: { encoding: 'application/json', schema: { type: 'ref', ref: 'com.example.defs#view' } },
					},
				},
			},
			{
				lexicon: 1,
				id: 'com.example.upload',
				defs: {
					main: {
						type: 'procedure',
						input: { encoding: 'image/png, image/jpeg' },
						output: { encoding: 'application/json', schema: { type: 'object', properties: {} } },
					},
				},
			},
			{
				lexicon: 1,
				id: 'com.example.subscribe',
				defs: {
					main: {
						type: 'subscription',
						subprotocol: 'xrpc.v1.json',
						message: { schema: { type: 'union', refs: ['com.example.defs#view'] } },
					},
				},
			},
			{
				lexicon: 1,
				id: 'com.example.group',
				defs: { main: { type: 'space', key: 'tid', collections: ['com.example.post'] } },
			},
			{
				lexicon: 1,
				id: 'com.example.permissions',
				defs: { main: { type: 'permission-set', permissions: [] } },
			},
		]);

		// permission sets have nothing to generate
		expect(Object.keys(api).toSorted()).toEqual([
			'ComExampleDefs',
			'ComExampleGetView',
			'ComExampleGroup',
			'ComExampleSubscribe',
			'ComExampleUpload',
		]);

		const { mainSchema: query } = api.ComExampleGetView;
		expect(query).toMatchObject({ type: 'xrpc_query', nsid: 'com.example.getView', output: { type: 'lex' } });
		expect(v.parse(query.params, { ids: ['a'] })).toEqual({ ids: ['a'], limit: 50 });
		// a required array can't be told apart from a missing one if it's empty
		expect(v.is(query.params, { ids: [] })).toBe(false);
		expect(query.output.schema).toBe(api.ComExampleDefs.viewSchema);

		expect(api.ComExampleUpload.mainSchema).toMatchObject({
			type: 'xrpc_procedure',
			params: null,
			input: { type: 'blob', encoding: ['image/png', 'image/jpeg'] },
			output: { type: 'lex' },
		});
		expect(api.ComExampleSubscribe.mainSchema).toMatchObject({
			type: 'xrpc_subscription',
			params: null,
			subprotocol: 'xrpc.v1.json',
			message: { type: 'variant', members: [api.ComExampleDefs.viewSchema] },
		});
		expect(api.ComExampleGroup.mainSchema).toMatchObject({
			type: 'space',
			nsid: 'com.example.group',
			collections: ['com.example.post'],
		});
		expect(v.is(api.ComExampleDefs.fooSchema, 'com.example.defs#foo')).toBe(true);
	});

	it.each<[id: Nsid, expected: string]>([
		['com.a.one', `import { ComAOne } from "@example/a";`],
		['com.b.one', `import { ComBOne } from "@example/named/com.b.one";`],
		['com.c.one', `import * as ComCOne from "@example/namespace";`],
	])('imports %s through a mapping', (id, expected) => {
		const files = generate(
			[createRecordDoc({ properties: { field: { type: 'ref', ref: id } } })],
			[
				{ nsid: ['com.a.*'], imports: '@example/a' },
				{ nsid: ['com.b.one'], imports: (nsid) => ({ type: 'named', from: `@example/named/${nsid}` }) },
				{ nsid: ['com.c.*'], imports: () => ({ type: 'namespace', from: '@example/namespace' }) },
			],
		);

		expect(files.get('types/com/example/record.ts')).toContain(expected);
	});

	it('throws on references to lexicons it was not given', () => {
		const document = createRecordDoc({ properties: { field: { type: 'ref', ref: 'com.missing.thing' } } });

		expect(() => generate([document])).toThrow(
			`'${NSID}' referenced non-existent 'com.missing.thing' namespace`,
		);
	});

	it('documents fields', () => {
		const files = generate([
			createRecordDoc({
				properties: {
					count: { type: 'integer', minimum: 0, default: 1, description: 'Deprecated: a */ b' },
					image: { type: 'blob', accept: ['image/*'], maxSize: 5 },
				},
			}),
		]);

		const code = files.get('types/com/example/record.ts');
		expect(code).toContain(
			['/**', ' * Deprecated: a \\*\\/ b', ' * @deprecated', ' * @minimum 0', ' * @default 1', '*/'].join(
				'\n',
			),
		);
		expect(code).toContain(' * @accept image/*\n * @maxSize 5\n');
	});

	it('keeps asterisks in descriptions from being read as emphasis', () => {
		const files = generate([
			createRecordDoc({
				properties: {
					pattern: { type: 'string', description: "ends with '*'; matches up to '*', like `at://*`" },
				},
			}),
		]);

		expect(files.get('types/com/example/record.ts')).toContain(
			" * ends with '\\*'; matches up to '\\*', like `at://*`\n",
		);
	});
});
