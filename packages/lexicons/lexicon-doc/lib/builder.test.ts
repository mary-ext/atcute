import type { Nsid } from '@atcute/lexicons/syntax';

import { describe, expect, it } from 'vitest';

import {
	type LexDocumentBuilder,
	array,
	blob,
	boolean,
	build,
	bytes,
	cidLink,
	document,
	integer,
	nullable,
	object,
	params,
	permissionSet,
	procedure,
	query,
	record,
	ref,
	repoPermission,
	required,
	rpcPermission,
	space,
	spacePermission,
	string,
	subscription,
	token,
	union,
	unknown,
} from './builder.ts';
import type * as t from './types.ts';

const ID = 'com.example.test';

/** builds the definitions of a document, along with any other documents it refers to */
const buildDefs = (
	defs: LexDocumentBuilder['defs'],
	others: Record<Nsid, LexDocumentBuilder['defs']> = {},
): t.LexiconDoc['defs'] => {
	const documents = [document({ id: ID, defs })];
	for (const id in others) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `for...in` widens the keys
		documents.push(document({ id: id as Nsid, defs: others[id as Nsid]! }));
	}

	return build({ documents })[ID]!.defs;
};

describe('fields', () => {
	it.each([
		['boolean', boolean({ default: true }), { type: 'boolean', default: true }],
		['integer', integer({ minimum: 0, maximum: 255 }), { type: 'integer', minimum: 0, maximum: 255 }],
		['string', string({ format: 'did', maxLength: 10 }), { type: 'string', format: 'did', maxLength: 10 }],
		['bytes', bytes({ minLength: 0, maxLength: 100 }), { type: 'bytes', minLength: 0, maxLength: 100 }],
		['cid-link', cidLink(), { type: 'cid-link' }],
		['blob', blob({ accept: ['image/*'], maxSize: 1 }), { type: 'blob', accept: ['image/*'], maxSize: 1 }],
		['unknown', unknown({ description: 'hi' }), { type: 'unknown', description: 'hi' }],
		[
			'array',
			array({ items: string(), minLength: 0, maxLength: 100 }),
			{ type: 'array', items: { type: 'string' }, minLength: 0, maxLength: 100 },
		],
	])('inlines a %s, unless it is a definition of its own', (_type, field, expected) => {
		const main = object({ properties: { field, required: required(field) } });

		expect(buildDefs({ main })).toEqual({
			main: { type: 'object', required: ['required'], properties: { field: expected, required: expected } },
		});
		expect(buildDefs({ main, field })).toEqual({
			main: {
				type: 'object',
				required: ['required'],
				properties: { field: { type: 'ref', ref: '#field' }, required: { type: 'ref', ref: '#field' } },
			},
			field: expected,
		});
		expect(buildDefs({ main }, { 'com.example.field': { main: field } })).toMatchObject({
			main: { properties: { field: { type: 'ref', ref: 'com.example.field' } } },
		});
	});

	it('refers to objects and tokens, which have to be definitions of their own', () => {
		for (const field of [object(), token()]) {
			const main = object({ properties: { field } });

			expect(buildDefs({ main, field }).main).toEqual({
				type: 'object',
				properties: { field: { type: 'ref', ref: '#field' } },
			});
			expect(() => buildDefs({ main })).toThrow('main/field: cannot be found as a top-level definition');
		}
	});

	it('builds refs and unions', () => {
		const post = object();
		const item = object();

		expect(
			buildDefs(
				{
					main: object({
						properties: {
							ref: ref({ ref: 'com.example.other#foo' }),
							union: union({ refs: [item, post, ref({ ref: '#foo' })], closed: true }),
						},
					}),
					item,
				},
				{ 'com.example.post': { main: post } },
			).main,
		).toEqual({
			type: 'object',
			properties: {
				ref: { type: 'ref', ref: 'com.example.other#foo' },
				union: { type: 'union', refs: ['#item', 'com.example.post', '#foo'], closed: true },
			},
		});

		expect(() => buildDefs({ main: object({ properties: { a: union({ refs: [item] }) } }) })).toThrow(
			`${ID}#main/a/refs/0: must be defined as a top-level definition`,
		);
		expect(() => union({ refs: [], closed: true })).toThrow(`union/refs: closed unions can't be empty`);
	});

	it('marks fields as required and nullable', () => {
		const main = object({
			properties: {
				optional: string(),
				required: required(string()),
				nullable: nullable(string()),
				requiredNullable: required(nullable(string())),
				nullableRequired: nullable(required(string())),
			},
		});

		expect(buildDefs({ main }).main).toMatchObject({
			required: ['required', 'requiredNullable', 'nullableRequired'],
			nullable: ['nullable', 'requiredNullable', 'nullableRequired'],
			properties: { optional: { type: 'string' }, nullableRequired: { type: 'string' } },
		});
	});
});

describe('constraints', () => {
	it.each([
		['boolean', () => boolean({ const: true, default: true })],
		['integer', () => integer({ minimum: 0, maximum: 100, enum: [10, 20], default: 20 })],
		['negative integer', () => integer({ maximum: 0, enum: [-1, -2], default: -1 })],
		['string enum', () => string({ minLength: 2, maxLength: 3, enum: ['foo', 'ba'], default: 'ba' })],
		['string known values', () => string({ maxLength: 3, knownValues: ['foo'], default: 'bar' })],
		['string default format', () => string({ format: 'did', default: 'did:web:example.com' })],
		['string const format', () => string({ format: 'nsid', const: 'com.example.foo' })],
		['string enum format', () => string({ format: 'handle', enum: ['alice.test', 'bob.test'] })],
		['string known values format', () => string({ format: 'uri', knownValues: ['dns:example.org'] })],
	])('allows a consistent %s', (_name, create) => {
		expect(create).not.toThrow();
	});

	it.each([
		[() => boolean({ const: true, default: false }), 'boolean/default: value must match const value'],

		[
			() => integer({ minimum: 10, maximum: 5 }),
			`integer/minimum: value (10) can't be greater than maximum value (5)`,
		],
		[() => integer({ const: 5, default: 10 }), 'integer/default: value must match const value'],
		[
			() => integer({ minimum: 10, default: 5 }),
			`integer/default: value (5) can't be lower than minimum value (10)`,
		],
		[
			() => integer({ minimum: 0, default: -1 }),
			`integer/default: value (-1) can't be lower than minimum value (0)`,
		],
		[
			() => integer({ maximum: 10, default: 15 }),
			`integer/default: value (15) can't be greater than maximum value (10)`,
		],
		[
			() => integer({ minimum: 10, const: 5 }),
			`integer/const: value (5) can't be lower than minimum value (10)`,
		],
		[
			() => integer({ maximum: 10, const: 15 }),
			`integer/const: value (15) can't be greater than maximum value (10)`,
		],
		[() => integer({ const: 5, enum: [1] }), `integer/const: const and enum can't be used together`],
		[
			() => integer({ minimum: 10, enum: [5, 15] }),
			`integer/enum[0]: value (5) can't be lower than minimum value (10)`,
		],
		[
			() => integer({ maximum: 10, enum: [5, 15] }),
			`integer/enum[1]: value (15) can't be greater than maximum value (10)`,
		],
		[() => integer({ enum: [10], default: 15 }), 'integer/default: value must be one of the enum values'],

		[
			() => string({ minLength: 10, maxLength: 5 }),
			`string/minLength: value (10) can't be greater than maximum length (5)`,
		],
		[
			() => string({ minGraphemes: 10, maxGraphemes: 5 }),
			`string/minGraphemes: value (10) can't be greater than maximum graphemes (5)`,
		],
		[() => string({ const: 'foo', default: 'bar' }), 'string/default: value must match const value'],
		[
			() => string({ minLength: 10, default: 'hi' }),
			'string/default: value ("hi") length 2, must be 10 <= len <= Infinity',
		],
		[
			() => string({ maxLength: 5, default: 'hello world' }),
			'string/default: value ("hello world") length 11, must be 0 <= len <= 5',
		],
		[
			() => string({ const: 'foo', enum: ['bar'], knownValues: ['baz'] }),
			`string/const: const and enum can't be used together`,
		],
		[
			() => string({ const: 'foo', knownValues: ['bar'] }),
			`string/const: const and knownValues can't be used together`,
		],
		[
			() => string({ enum: ['foo'], knownValues: ['bar'] }),
			`string/enum: enum and knownValues can't be used together`,
		],
		[() => string({ enum: ['foo'], default: 'bar' }), 'string/default: value must be one of the enum values'],
		[
			() => string({ minLength: 5, enum: ['hi', 'hello'] }),
			'string/enum[0]: value ("hi") length 2, must be 5 <= len <= Infinity',
		],
		[
			() => string({ maxLength: 5, enum: ['hi', 'worlds'] }),
			'string/enum[1]: value ("worlds") length 6, must be 0 <= len <= 5',
		],
		[
			() => string({ minLength: 5, knownValues: ['hi'] }),
			'string/knownValues[0]: value ("hi") length 2, must be 5 <= len <= Infinity',
		],
		[
			() => string({ format: 'did', default: 'not-a-did' }),
			`string/default: value ("not-a-did") does not match format 'did'`,
		],
		[
			() => string({ format: 'nsid', const: 'not an nsid' }),
			`string/const: value ("not an nsid") does not match format 'nsid'`,
		],
		[
			() => string({ format: 'handle', enum: ['alice.test', 'invalid!'] }),
			`string/enum[1]: value ("invalid!") does not match format 'handle'`,
		],
		[
			() => string({ format: 'uri', knownValues: ['dns:example.org', 'not a uri'] }),
			`string/knownValues[1]: value ("not a uri") does not match format 'uri'`,
		],

		[
			() => bytes({ minLength: 10, maxLength: 5 }),
			`bytes/minLength: value (10) can't be greater than maximum length (5)`,
		],
		[
			() => array({ items: string(), minLength: 10, maxLength: 5 }),
			`array/minLength: value (10) can't be greater than maximum length (5)`,
		],
		[
			() => subscription({ subprotocol: 'xrpc v1 json' }),
			'subscription/subprotocol: value must be a valid websocket subprotocol name',
		],
		[() => permissionSet({ permissions: [] }), `permission-set/permissions: array can't be empty`],
		[() => repoPermission({ collection: [] }), `repo-permission/collection: value can't be empty`],
		[() => rpcPermission({ lxm: [], aud: '*' }), `rpc-permission/lxm: value can't be empty`],
		[
			() => spacePermission({ spaceType: ID, collection: [] }),
			`space-permission/collection: value can't be empty`,
		],
		[() => spacePermission({ spaceType: ID, action: [] }), `space-permission/action: value can't be empty`],
		[() => spacePermission({ spaceType: ID, manage: [] }), `space-permission/manage: value can't be empty`],
	])('%#: $1', (create, message) => {
		expect(create).toThrow(message);
	});
});

describe('tokens', () => {
	const black = token();
	const white = token();

	it('can be used in place of strings', () => {
		expect(
			buildDefs({
				main: string({ default: black, knownValues: [black, white] }),
				constant: string({ const: black }),
				closed: string({ enum: [black, 'other'] }),
				black,
				white,
			}),
		).toEqual({
			main: { type: 'string', default: `${ID}#black`, knownValues: [`${ID}#black`, `${ID}#white`] },
			constant: { type: 'string', const: `${ID}#black` },
			closed: { type: 'string', enum: [`${ID}#black`, 'other'] },
			black: { type: 'token' },
			white: { type: 'token' },
		});
	});

	// what tokens resolve to isn't known until they're built
	it.each([
		['const', string({ const: black, minLength: 1000 }), 'length 22, must be 1000 <= len <= Infinity'],
		['default', string({ default: black, maxLength: 5 }), 'length 22, must be 0 <= len <= 5'],
		['enum/0', string({ enum: [black], minLength: 1000 }), 'length 22, must be 1000 <= len <= Infinity'],
		['knownValues/0', string({ knownValues: [black], maxLength: 5 }), 'length 22, must be 0 <= len <= 5'],
		['const', string({ const: black, format: 'did' }), `does not match format 'did'`],
		['default', string({ default: black, format: 'handle' }), `does not match format 'handle'`],
		['enum/0', string({ enum: [black], format: 'cid' }), `does not match format 'cid'`],
		[
			'knownValues/0',
			string({ knownValues: [black], format: 'datetime' }),
			`does not match format 'datetime'`,
		],
	])('are checked against constraints when built: %s', (path, main, message) => {
		const run = () => buildDefs({ main, black });

		expect(run).toThrow(`${ID}#main/${path}:`);
		expect(run).toThrow(message);
	});

	it('can match a format', () => {
		const main = string({ const: black, format: 'nsid' });

		expect(buildDefs({ main }, { 'com.example.black': { main: black } })).toEqual({
			main: { type: 'string', const: 'com.example.black', format: 'nsid' },
		});
	});
});

describe('primary definitions', () => {
	const view = object();
	const event = object();

	it('builds records', () => {
		const main = record({ key: 'tid', record: object({ properties: { text: required(string()) } }) });

		expect(buildDefs({ main }).main).toEqual({
			type: 'record',
			key: 'tid',
			record: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
		});
	});

	it('builds queries', () => {
		const main = query({
			parameters: params({
				properties: { actor: required(string()), tags: array({ items: string() }) },
			}),
			output: { encoding: 'application/json', schema: view },
			errors: [{ name: 'NotFound' }],
		});

		expect(buildDefs({ main, view }).main).toEqual({
			type: 'query',
			parameters: {
				type: 'params',
				required: ['actor'],
				properties: { actor: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
			},
			output: { encoding: 'application/json', schema: { type: 'ref', ref: '#view' } },
			errors: [{ name: 'NotFound' }],
		});
	});

	it('builds procedures', () => {
		const main = procedure({
			input: { encoding: '*/*' },
			output: { encoding: 'application/json', schema: object({ properties: { id: string() } }) },
		});

		expect(buildDefs({ main }).main).toEqual({
			type: 'procedure',
			input: { encoding: '*/*' },
			output: {
				encoding: 'application/json',
				schema: { type: 'object', properties: { id: { type: 'string' } } },
			},
		});
	});

	it('builds subscriptions', () => {
		const main = subscription({
			subprotocol: 'xrpc.v1.json',
			message: { schema: union({ refs: [event] }) },
		});

		expect(buildDefs({ main, event }).main).toEqual({
			type: 'subscription',
			subprotocol: 'xrpc.v1.json',
			message: { schema: { type: 'union', refs: ['#event'] } },
		});
		expect(buildDefs({ main: subscription() }).main).toEqual({ type: 'subscription' });
	});

	it.each([
		['record', record({ record: object() })],
		['query', query()],
		['procedure', procedure()],
		['subscription', subscription()],
		['permission-set', permissionSet({ permissions: [repoPermission({ collection: ['com.example.foo'] })] })],
	])('requires a %s to be the main definition', (type, def) => {
		expect(() => document({ id: ID, defs: { main: def, other: object(), token: token() } })).not.toThrow();
		expect(() => document({ id: ID, defs: { other: def } })).toThrow(
			`${ID}#other: ${type} must be the main definition`,
		);
	});
});

describe('permission sets', () => {
	const post = record({ record: object() });
	const getPost = query();
	const createPost = procedure();
	const subscribePosts = subscription();
	const forum = space({
		key: 'any',
		title: 'Forum',
		'title:lang': { es: 'Foro' },
		collections: [post, 'com.example.reply'],
	});

	const others: Record<Nsid, LexDocumentBuilder['defs']> = {
		'com.example.post': { main: post },
		'com.example.getPost': { main: getPost },
		'com.example.createPost': { main: createPost },
		'com.example.subscribePosts': { main: subscribePosts },
		'com.example.forum': { main: forum },
	};

	it('builds every kind of permission, resolving references', () => {
		const main = permissionSet({
			description: 'test scope',
			title: 'Test Scope',
			'title:lang': { 'pt-BR': 'Escopo de Teste' },
			detail: 'This is a test scope',
			'detail:lang': { 'pt-BR': 'Este é um escopo de teste' },
			permissions: [
				repoPermission({ collection: ['com.example.like', post], action: ['create', 'update'] }),
				repoPermission({ collection: ['com.example.like'] }),
				rpcPermission({ lxm: [getPost, 'com.example.foo', createPost, subscribePosts], aud: '*' }),
				rpcPermission({ lxm: ['com.example.foo'], aud: 'inherit' }),
				spacePermission({ spaceType: forum, collection: [post], action: ['read', 'create'] }),
			],
		});

		expect(buildDefs({ main }, others).main).toEqual({
			type: 'permission-set',
			description: 'test scope',
			title: 'Test Scope',
			'title:lang': { 'pt-BR': 'Escopo de Teste' },
			detail: 'This is a test scope',
			'detail:lang': { 'pt-BR': 'Este é um escopo de teste' },
			permissions: [
				{
					type: 'permission',
					resource: 'repo',
					collection: ['com.example.like', 'com.example.post'],
					action: ['create', 'update'],
				},
				{ type: 'permission', resource: 'repo', collection: ['com.example.like'] },
				{
					type: 'permission',
					resource: 'rpc',
					lxm: [
						'com.example.getPost',
						'com.example.foo',
						'com.example.createPost',
						'com.example.subscribePosts',
					],
					aud: '*',
				},
				{ type: 'permission', resource: 'rpc', lxm: ['com.example.foo'], inheritAud: true },
				{
					type: 'permission',
					resource: 'space',
					spaceType: 'com.example.forum',
					collection: ['com.example.post'],
					action: ['read', 'create'],
				},
			],
		});
	});

	it('builds spaces', () => {
		expect(buildDefs({ main: forum }, { 'com.example.post': { main: post } }).main).toEqual({
			type: 'space',
			key: 'any',
			title: 'Forum',
			'title:lang': { es: 'Foro' },
			collections: ['com.example.post', 'com.example.reply'],
		});
	});

	it.each([
		['collection/0', repoPermission({ collection: [post] })],
		['lxm/0', rpcPermission({ lxm: [getPost], aud: '*' })],
		['spaceType', spacePermission({ spaceType: forum })],
		['collection/0', spacePermission({ spaceType: 'com.example.forum', collection: [post] })],
	])('requires references to be defined in a document: %s', (path, permission) => {
		const run = () => buildDefs({ main: permissionSet({ permissions: [permission] }) });

		expect(run).toThrow(`${path}: must be defined as a top-level definition`);
	});
});
