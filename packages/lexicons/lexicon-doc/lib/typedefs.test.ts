import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import {
	refineLexPermission,
	refineLexPermissionSet,
	refineLexSpace,
	refineLexiconDoc,
} from './refinements.ts';
import { lexBlob, lexBytes, lexInteger, lexSpace, lexString, lexiconDoc } from './typedefs.ts';

describe('signed integer bounds', () => {
	it('accepts negative value bounds on lexInteger', () => {
		expect(v.is(lexInteger, { type: 'integer', minimum: -90, maximum: 90 })).toBe(true);
		expect(v.is(lexInteger, { type: 'integer', const: -5 })).toBe(true);
		expect(v.is(lexInteger, { type: 'integer', default: -1 })).toBe(true);
		expect(v.is(lexInteger, { type: 'integer', enum: [-1, 0, 1] })).toBe(true);
	});

	it('still rejects fractional value bounds on lexInteger', () => {
		expect(v.is(lexInteger, { type: 'integer', minimum: 1.5 })).toBe(false);
	});
});

describe('unsigned length/size bounds', () => {
	it('rejects negative lengths and sizes', () => {
		expect(v.is(lexString, { type: 'string', minLength: -1 })).toBe(false);
		expect(v.is(lexBytes, { type: 'bytes', maxLength: -3 })).toBe(false);
		expect(v.is(lexBlob, { type: 'blob', maxSize: -1 })).toBe(false);
	});

	it('rejects negative document revision', () => {
		expect(v.is(lexiconDoc, { lexicon: 1, id: 'com.example.foo', revision: -1, defs: {} })).toBe(false);
	});
});

describe('spaces definitions', () => {
	it('accepts space-ref string format', () => {
		expect(v.is(lexString, { type: 'string', format: 'space-ref' })).toBe(true);
	});

	it('validates lexSpace definitions', () => {
		const validSpace = {
			type: 'space',
			key: 'any',
			title: 'AtmoBoards Forum',
			description: 'a discussion forum',
			'title:lang': { es: 'Foro AtmoBoards' },
			collections: ['com.atmoboards.thread', 'com.atmoboards.reply'],
		} as const;

		expect(v.is(lexSpace, validSpace)).toBe(true);
		expect(v.is(lexSpace, { type: 'space', key: 'tid', collections: [] })).toBe(true);
		expect(v.is(lexSpace, { type: 'space', key: 'literal:self', collections: [] })).toBe(true);

		// key and collections are required
		expect(v.is(lexSpace, { type: 'space', collections: [] })).toBe(false);
		expect(v.is(lexSpace, { type: 'space', key: 'any' })).toBe(false);
	});

	it('refines space definitions and main-only placement', () => {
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

		expect(
			refineLexiconDoc({
				lexicon: 1,
				id: 'com.example.forum',
				defs: {
					other: {
						type: 'space',
						key: 'any',
						collections: [],
					},
				},
			}),
		).toEqual([{ message: 'space must be the main definition', path: ['other'] }]);
	});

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

describe('permission-set refinements', () => {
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
