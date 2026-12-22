import { describe, expect, it } from 'vitest';

import {
	type RefineIssue,
	refineLexArray,
	refineLexInteger,
	refineLexPermission,
	refineLexPermissionSet,
	refineLexSpace,
	refineLexString,
	refineLexXrpcSubscription,
	refineLexiconDoc,
} from './refinements.ts';
import type * as t from './types.ts';

const pathsOf = (issues: RefineIssue[]): string[] => issues.map(({ path }) => path.join('/'));

describe('refineLexInteger()', () => {
	it.each<Partial<t.LexInteger>>([
		{ const: 5 },
		{ enum: [0, 1], default: 0 },
		{ minimum: 0, maximum: 5, default: 0 },
		{ minimum: 5, const: 5 },
		{ maximum: -1 },
		{ const: -5 },
		{ enum: [-1, 0, 1], default: -1 },
	])('accepts %j', (spec) => {
		expect(refineLexInteger({ type: 'integer', ...spec })).toEqual([]);
	});

	it.each<[spec: Partial<t.LexInteger>, paths: string[]]>([
		[{ minimum: 2, maximum: 1 }, ['minimum']],
		[{ minimum: 5, const: 4 }, ['const']],
		[{ minimum: 5, default: 4 }, ['default']],
		[{ maximum: 5, enum: [4, 5, 6] }, ['enum/2']],
		[{ const: 1, default: 2 }, ['default']],
		[{ enum: [1, 2], default: 3 }, ['default']],
		[{ const: 1, enum: [1] }, ['const']],
	])('rejects %j', (spec, paths) => {
		expect(pathsOf(refineLexInteger({ type: 'integer', ...spec }))).toEqual(paths);
	});
});

const refineString = (spec: Partial<t.LexString>): string[] => {
	return pathsOf(refineLexString({ type: 'string', ...spec }));
};

describe('refineLexString()', () => {
	it.each(['enum', 'knownValues'] as const)('reports which of the values in %s is at fault', (field) => {
		expect(refineString({ [field]: ['a', 'aaaa'], maxLength: 3 })).toEqual([`${field}/1`]);
		expect(refineString({ [field]: ['a', 'aaaa'], maxGraphemes: 3 })).toEqual([`${field}/1`]);
		expect(refineString({ [field]: ['com.example.foo', 'a'], format: 'nsid' })).toEqual([`${field}/1`]);
	});
});

describe('refineLexArray()', () => {
	const invalid: t.LexInteger = { type: 'integer', minimum: 2, maximum: 1 };

	it('checks nested definitions only when deep', () => {
		const spec: t.LexArray = { type: 'array', items: { type: 'array', items: invalid } };

		expect(refineLexArray(spec)).toEqual([]);
		expect(pathsOf(refineLexArray(spec, true))).toEqual(['items/items/minimum']);
	});
});

describe('refineLexXrpcSubscription()', () => {
	it('reports issues with parameters and messages', () => {
		const spec: t.LexXrpcSubscription = {
			type: 'subscription',
			subprotocol: 'not valid',
			parameters: { type: 'params', properties: { cursor: { type: 'integer', minimum: 2, maximum: 1 } } },
			message: { schema: { type: 'union', refs: ['#event', 'not valid'] } },
		};

		expect(pathsOf(refineLexXrpcSubscription(spec, true))).toEqual([
			'subprotocol',
			'parameters/properties/cursor/minimum',
			'message/schema/refs/1',
		]);
	});
});

describe('refineLexiconDoc()', () => {
	it('reports issues by definition', () => {
		const doc: t.LexiconDoc = {
			lexicon: 1,
			id: 'com.example.forum',
			defs: {
				'not valid': { type: 'token' },
				other: { type: 'space', key: 'any', collections: [] },
				number: { type: 'integer', minimum: 2, maximum: 1 },
			},
		};

		const shallow = [
			{ message: 'invalid definition id', path: ['defs', 'not valid'] },
			{ message: 'space must be the main definition', path: ['defs', 'other'] },
		];

		expect(refineLexiconDoc(doc)).toEqual(shallow);
		expect(refineLexiconDoc(doc, true)).toEqual([
			...shallow,
			{
				message: `minimum value can't be greater than maximum value`,
				path: ['defs', 'number', 'minimum'],
			},
		]);
	});

	it.each<t.LexUserType>([
		{ type: 'record', record: { type: 'object' } },
		{ type: 'query' },
		{ type: 'procedure' },
		{ type: 'subscription' },
		{ type: 'permission-set', permissions: [] },
		{ type: 'space', key: 'any', collections: [] },
	])('only allows $type as the main definition', (def) => {
		const issues = (id: string) => {
			return refineLexiconDoc({ lexicon: 1, id: 'com.example.foo', defs: { [id]: def } });
		};

		expect(issues('main')).toEqual([]);
		expect(issues('other')).toEqual([
			{ message: `${def.type} must be the main definition`, path: ['defs', 'other'] },
		]);
	});
});

describe('refineLexSpace()', () => {
	it('checks the key and title', () => {
		expect(
			refineLexSpace({
				type: 'space',
				key: 'any',
				title: 'Forum',
				'title:lang': { en: 'Forum' },
				collections: ['com.example.post'],
			}),
		).toEqual([]);

		expect(
			refineLexSpace({
				type: 'space',
				key: 'literal:..',
				title: '',
				collections: [],
			}),
		).toHaveLength(2);
	});
});

describe('refineLexPermission()', () => {
	it('refines space permissions', () => {
		expect(
			refineLexPermission({
				type: 'permission',
				resource: 'space',
				spaceType: 'com.example.group',
				authority: 'self',
				skey: '*',
				collection: ['com.example.post', '*'],
				action: ['read', 'create'],
				manage: ['update'],
			}),
		).toEqual([]);

		expect(
			refineLexPermission({
				type: 'permission',
				resource: 'space',
				spaceType: '*',
				authority: 'not-a-did',
				skey: '..',
				collection: [],
				action: ['invalid'],
				manage: ['read'],
			}),
		).toHaveLength(6);
	});
});

describe('refineLexPermissionSet()', () => {
	it('reports nested permission issues under the permissions path', () => {
		expect(
			refineLexPermissionSet(
				{
					type: 'permission-set',
					permissions: [{ type: 'permission', resource: 'repo', collection: ['*'] }],
				},
				true,
			),
		).toEqual([{ message: `collection can't be a wildcard`, path: ['permissions', 0, 'collection', 0] }]);
	});

	it('allows same-group and child sub-namespace resources in permission-set', () => {
		expect(
			refineLexiconDoc(
				{
					lexicon: 1,
					id: 'com.example.authFull',
					defs: {
						main: {
							type: 'permission-set',
							permissions: [
								{
									type: 'permission',
									resource: 'repo',
									collection: ['com.example.post', 'com.example.sub.reply'],
								},
								{
									type: 'permission',
									resource: 'rpc',
									lxm: ['com.example.getFeed', 'com.example.sub.search'],
									inheritAud: true,
								},
								{
									type: 'permission',
									resource: 'space',
									spaceType: 'com.example.sub.forum',
									// space collections may live under a different authority
									collection: ['org.other.thread'],
								},
							],
						},
					},
				},
				true,
			),
		).toEqual([]);
	});

	it('rejects permission-set resources outside the document namespace authority', () => {
		expect(
			refineLexiconDoc(
				{
					lexicon: 1,
					id: 'com.example.sub.authFull',
					defs: {
						main: {
							type: 'permission-set',
							permissions: [
								{
									type: 'permission',
									resource: 'repo',
									// parent namespace, sibling prefix, and unrelated namespace
									collection: ['com.example.post', 'com.example.sub2.post', 'app.bsky.feed.post'],
								},
								{
									type: 'permission',
									resource: 'rpc',
									lxm: ['com.example.sub.ok', 'com.example.parentRpc'],
									inheritAud: true,
								},
								{
									type: 'permission',
									resource: 'space',
									spaceType: 'com.example.forum',
								},
							],
						},
					},
				},
				true,
			),
		).toEqual([
			{
				message: `collection 'com.example.post' must be under namespace 'com.example.sub'`,
				path: ['defs', 'main', 'permissions', 0, 'collection', 0],
			},
			{
				message: `collection 'com.example.sub2.post' must be under namespace 'com.example.sub'`,
				path: ['defs', 'main', 'permissions', 0, 'collection', 1],
			},
			{
				message: `collection 'app.bsky.feed.post' must be under namespace 'com.example.sub'`,
				path: ['defs', 'main', 'permissions', 0, 'collection', 2],
			},
			{
				message: `lxm 'com.example.parentRpc' must be under namespace 'com.example.sub'`,
				path: ['defs', 'main', 'permissions', 1, 'lxm', 1],
			},
			{
				message: `spaceType 'com.example.forum' must be under namespace 'com.example.sub'`,
				path: ['defs', 'main', 'permissions', 2, 'spaceType'],
			},
		]);
	});
});
