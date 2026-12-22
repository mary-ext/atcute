import { describe, expect, it } from 'vitest';

import type { LexArray, LexDefinableField, LexObject, LexRef, LexRefUnion, LexUserType } from '../types.ts';

import { type ParsedLexiconRef, findExternalReferences, formatLexiconRef, parseLexiconRef } from './refs.ts';

const NSID = 'com.example.lexicon';

describe('formatLexiconRef', () => {
	it.each<[parsed: ParsedLexiconRef, context: ParsedLexiconRef['nsid'] | undefined, expected: string]>([
		[{ nsid: NSID, defId: 'main' }, undefined, NSID],
		[{ nsid: NSID, defId: 'viewerState' }, undefined, `${NSID}#viewerState`],
		[{ nsid: NSID, defId: 'viewerState' }, NSID, '#viewerState'],
		[{ nsid: NSID, defId: 'main' }, NSID, '#main'],
		[{ nsid: NSID, defId: 'viewerState' }, 'com.example.other', `${NSID}#viewerState`],
	])('formats %j within %s as %s', (parsed, context, expected) => {
		expect(formatLexiconRef(parsed, context)).toBe(expected);
	});
});

describe('parseLexiconRef', () => {
	it.each([
		[NSID, undefined, { nsid: NSID, defId: 'main' }],
		[`${NSID}#main`, undefined, { nsid: NSID, defId: 'main' }],
		[`${NSID}#viewerState`, 'com.example.other', { nsid: NSID, defId: 'viewerState' }],
		['#viewerState', NSID, { nsid: NSID, defId: 'viewerState' }],
	] as const)('parses %s within %s', (input, context, expected) => {
		expect(parseLexiconRef(input, context)).toEqual(expected);
	});

	it.each([
		['#viewerState', undefined, 'relative ref requires context nsid'],
		['invalid', undefined, 'invalid nsid: invalid'],
		['invalid#main', undefined, 'invalid nsid in ref'],
		[`${NSID}#`, undefined, 'invalid def id in ref'],
		[`${NSID}#123`, undefined, 'invalid def id in ref'],
		[`${NSID}#foo#bar`, undefined, 'invalid def id in ref'],
		['#', NSID, 'invalid def id in ref'],
		['#123', NSID, 'invalid def id in ref'],
		['#foo-bar', NSID, 'invalid def id in ref'],
	] as const)('rejects %s within %s', (input, context, message) => {
		expect(() => parseLexiconRef(input, context)).toThrow(message);
	});
});

const ID = 'com.example.test';

const ref = (target: string): LexRef => ({ type: 'ref', ref: target });
const union = (...refs: string[]): LexRefUnion => ({ type: 'union', refs });
const array = (items: LexDefinableField): LexArray => ({ type: 'array', items });
const object = (...fields: LexDefinableField[]): LexObject => ({
	type: 'object',
	properties: Object.fromEntries(fields.map((field, idx) => [`field${idx}`, field])),
});

const find = (defs: Record<string, LexUserType>, defId?: string): string[] => {
	return [...findExternalReferences({ lexicon: 1, id: ID, defs }, defId)].toSorted();
};

describe('findExternalReferences', () => {
	it.each<[name: string, main: LexUserType, expected: string[]]>([
		['types without references', object({ type: 'string' }, { type: 'integer' }), []],
		['refs', object(ref('com.example.a')), ['com.example.a']],
		['unions', object(union('com.example.a', 'com.example.b#c')), ['com.example.a', 'com.example.b#c']],
		['arrays', array(array(ref('com.example.a'))), ['com.example.a']],
		['records', { type: 'record', record: object(ref('com.example.a')) }, ['com.example.a']],
		[
			'queries',
			{ type: 'query', output: { encoding: 'application/json', schema: ref('com.example.a') } },
			['com.example.a'],
		],
		[
			'procedures',
			{
				type: 'procedure',
				input: { encoding: 'application/json', schema: ref('com.example.a') },
				output: { encoding: 'application/json', schema: object(ref('com.example.b')) },
			},
			['com.example.a', 'com.example.b'],
		],
		[
			'subscriptions',
			{ type: 'subscription', message: { schema: union('com.example.a') } },
			['com.example.a'],
		],
		[
			'permission sets, skipping wildcards, invalid NSIDs, itself, and unknown resources',
			{
				type: 'permission-set',
				permissions: [
					{ type: 'permission', resource: 'repo', collection: ['*', 'invalid', ID, 'com.example.repo'] },
					{ type: 'permission', resource: 'rpc', lxm: ['*', 'invalid', 'com.example.rpc'], aud: '*' },
					{ type: 'permission', resource: 'space', spaceType: '*', collection: ['*', 'com.example.note'] },
					{ type: 'permission', resource: 'space', spaceType: 'com.example.space' },
					{ type: 'permission', resource: 'other', collection: ['com.example.other'] },
				],
			},
			['com.example.note', 'com.example.repo', 'com.example.rpc', 'com.example.space'],
		],
		[
			'spaces, skipping itself',
			{ type: 'space', key: 'any', collections: [ID, 'com.example.a'] },
			['com.example.a'],
		],
		['repeated references', object(ref('com.example.a'), ref('com.example.a')), ['com.example.a']],
		[
			'references, skipping invalid ones',
			object(
				ref('garbage'),
				ref('not-an-nsid#main'),
				ref('com.example.a#'),
				ref('com.example.a#123'),
				ref('com.example.a#foo#bar'),
				ref('com.example.a#foo-bar'),
				ref('com.example.a#foo_bar'),
				union('invalid', 'also-invalid#foo', 'lex:at.inlay.defs#main', 'com.example.b'),
			),
			['com.example.a#foo_bar', 'com.example.b'],
		],
		['internal references', object(ref('#other'), ref(`${ID}#other`), ref(ID)), []],
	])('handles %s', (_name, main, expected) => {
		expect(find({ main })).toEqual(expected);
		expect(find({ main }, 'main')).toEqual(expected);
	});

	describe('when starting from a definition', () => {
		const defs: Record<string, LexUserType> = {
			main: object(ref('#tree')),
			tree: object(array(ref('#tree')), union('#leaf', ID), ref('com.example.tree')),
			leaf: object(ref(`${ID}#tree`), ref('com.example.leaf')),
			self: object(ref(ID)),
			unrelated: object(ref('com.example.unrelated'), ref('#missing'), ref('#toString')),
		};

		it.each([
			// `tree`, `leaf` and `main` form a cycle
			['main', ['com.example.leaf', 'com.example.tree']],
			['leaf', ['com.example.leaf', 'com.example.tree']],
			['self', ['com.example.leaf', 'com.example.tree']],
			['unrelated', ['com.example.unrelated']],
			['missing', []],
			['toString', []],
		])('only follows what %s refers to', (defId, expected) => {
			expect(find(defs, defId)).toEqual(expected);
		});

		it('includes every definition otherwise', () => {
			expect(find(defs)).toEqual(['com.example.leaf', 'com.example.tree', 'com.example.unrelated']);
		});
	});
});
