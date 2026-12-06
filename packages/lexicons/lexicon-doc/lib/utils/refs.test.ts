import { describe, expect, it } from 'vitest';

import type { LexiconDoc } from '../types.ts';

import { findExternalReferences, formatLexiconRef, parseLexiconRef } from './refs.ts';

describe('formatLexiconRef', () => {
	it('formats nsid with main defId as bare nsid', () => {
		const result = formatLexiconRef({ nsid: 'com.example.lexicon', defId: 'main' });
		expect(result).toBe('com.example.lexicon');
	});

	it('formats nsid with non-main defId as nsid#defId', () => {
		const result = formatLexiconRef({ nsid: 'com.example.lexicon', defId: 'viewerState' });
		expect(result).toBe('com.example.lexicon#viewerState');
	});

	it('formats as relative ref when context matches nsid', () => {
		const result = formatLexiconRef(
			{ nsid: 'com.example.lexicon', defId: 'viewerState' },
			'com.example.lexicon',
		);
		expect(result).toBe('#viewerState');
	});

	it('formats as absolute ref when context does not match', () => {
		const result = formatLexiconRef(
			{ nsid: 'com.example.lexicon', defId: 'viewerState' },
			'com.example.other',
		);
		expect(result).toBe('com.example.lexicon#viewerState');
	});

	it('formats main defId as relative when context matches', () => {
		const result = formatLexiconRef({ nsid: 'com.example.lexicon', defId: 'main' }, 'com.example.lexicon');
		expect(result).toBe('#main');
	});
});

describe('parseLexiconRef', () => {
	it('parses a bare NSID with defId defaulting to main', () => {
		const result = parseLexiconRef('com.example.lexicon');
		expect(result).toEqual({ nsid: 'com.example.lexicon', defId: 'main' });
	});

	it('parses an NSID with fragment', () => {
		const result = parseLexiconRef('com.example.lexicon#viewerState');
		expect(result).toEqual({ nsid: 'com.example.lexicon', defId: 'viewerState' });
	});

	it('parses a relative ref with context', () => {
		const result = parseLexiconRef('#viewerState', 'com.example.lexicon');
		expect(result).toEqual({ nsid: 'com.example.lexicon', defId: 'viewerState' });
	});

	it('throws on relative ref without context', () => {
		expect(() => parseLexiconRef('#viewerState')).toThrow('relative ref requires context nsid');
	});

	it('throws on invalid nsid', () => {
		expect(() => parseLexiconRef('invalid')).toThrow('invalid nsid');
	});

	it('throws on invalid nsid in ref with fragment', () => {
		expect(() => parseLexiconRef('invalid#main')).toThrow('invalid nsid in ref');
	});

	it('handles NSID with explicit #main fragment', () => {
		const result = parseLexiconRef('app.bsky.feed.post#main');
		expect(result).toEqual({ nsid: 'app.bsky.feed.post', defId: 'main' });
	});

	it('throws on invalid fragment in absolute ref', () => {
		expect(() => parseLexiconRef('com.example.lexicon#')).toThrow('invalid def id in ref');
		expect(() => parseLexiconRef('com.example.lexicon#123')).toThrow('invalid def id in ref');
		expect(() => parseLexiconRef('com.example.lexicon#foo#bar')).toThrow('invalid def id in ref');
	});

	it('throws on invalid fragment in relative ref', () => {
		expect(() => parseLexiconRef('#', 'com.example.lexicon')).toThrow('invalid def id in ref');
		expect(() => parseLexiconRef('#123', 'com.example.lexicon')).toThrow('invalid def id in ref');
		expect(() => parseLexiconRef('#foo-bar', 'com.example.lexicon')).toThrow('invalid def id in ref');
	});
});

describe('findExternalReferences', () => {
	it('returns empty set for document with no references', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						name: { type: 'string' },
						age: { type: 'integer' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('finds external references in ref types', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						user: { type: 'ref', ref: 'com.example.user#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.user#main')).toBe(true);
	});

	it('finds external references in unions', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						item: {
							type: 'union',
							refs: ['com.example.post#main', 'com.example.comment#main', 'com.example.like#main'],
							closed: false,
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(3);
		expect(refs.has('com.example.post#main')).toBe(true);
		expect(refs.has('com.example.comment#main')).toBe(true);
		expect(refs.has('com.example.like#main')).toBe(true);
	});

	it('ignores internal hash references', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: '#otherDef' },
					},
				},
				otherDef: {
					type: 'object',
					properties: {
						value: { type: 'string' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('ignores references to same document with full NSID', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: 'com.example.test#otherDef' },
					},
				},
				otherDef: {
					type: 'object',
					properties: {
						value: { type: 'string' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('follows internal references to find external references', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: '#internalDef' },
					},
				},
				internalDef: {
					type: 'object',
					properties: {
						user: { type: 'ref', ref: 'com.example.user#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.user#main')).toBe(true);
	});

	it('handles circular references without infinite recursion', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: '#defA' },
					},
				},
				defA: {
					type: 'object',
					properties: {
						b: { type: 'ref', ref: '#defB' },
					},
				},
				defB: {
					type: 'object',
					properties: {
						// Circular reference back to defA
						a: { type: 'ref', ref: '#defA' },
					},
				},
			},
		};

		// Should not throw or hang
		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('handles self-referential circular references', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						// Self reference
						child: { type: 'ref', ref: '#main' },
					},
				},
			},
		};

		// Should not throw or hang
		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('handles circular references with full NSID', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: 'com.example.test#defA' },
					},
				},
				defA: {
					type: 'object',
					properties: {
						// Circular reference using full NSID
						back: { type: 'ref', ref: 'com.example.test#main' },
					},
				},
			},
		};

		// Should not throw or hang
		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('handles circular references in unions', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: {
							type: 'union',
							refs: ['#defA', '#defB'],
							closed: false,
						},
					},
				},
				defA: {
					type: 'object',
					properties: {
						item: {
							type: 'union',
							refs: ['#defB', '#main'],
							closed: false,
						},
					},
				},
				defB: {
					type: 'object',
					properties: {
						item: {
							type: 'union',
							refs: ['#defA', 'com.example.external#main'],
							closed: false,
						},
					},
				},
			},
		};

		// Should not throw or hang, and should find the external ref
		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.external#main')).toBe(true);
	});

	it('finds references in arrays', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						items: {
							type: 'array',
							items: { type: 'ref', ref: 'com.example.item#main' },
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.item#main')).toBe(true);
	});

	it('finds references in procedures', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'procedure',
					input: {
						encoding: 'application/json',
						schema: {
							type: 'object',
							properties: {
								user: { type: 'ref', ref: 'com.example.user#main' },
							},
						},
					},
					output: {
						encoding: 'application/json',
						schema: {
							type: 'object',
							properties: {
								result: { type: 'ref', ref: 'com.example.result#main' },
							},
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(2);
		expect(refs.has('com.example.user#main')).toBe(true);
		expect(refs.has('com.example.result#main')).toBe(true);
	});

	it('finds references in queries', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'query',
					output: {
						encoding: 'application/json',
						schema: {
							type: 'object',
							properties: {
								data: { type: 'ref', ref: 'com.example.data#main' },
							},
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.data#main')).toBe(true);
	});

	it('finds references in subscriptions', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'subscription',
					message: {
						schema: {
							type: 'union',
							refs: ['com.example.event#main'],
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.event#main')).toBe(true);
	});

	it('finds references in records', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'record',
					key: 'tid',
					record: {
						type: 'object',
						properties: {
							author: { type: 'ref', ref: 'com.example.author#main' },
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.author#main')).toBe(true);
	});

	it('finds references in permission sets', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.permissions',
			defs: {
				main: {
					type: 'permission-set',
					permissions: [
						{
							type: 'permission',
							resource: 'repo',
							collection: ['com.example.post', 'com.example.like'],
							action: ['create', 'delete'],
						},
						{
							type: 'permission',
							resource: 'rpc',
							lxm: ['com.example.getFeed', 'com.example.createPost'],
							aud: '*',
						},
						{
							type: 'permission',
							resource: 'space',
							spaceType: 'com.example.forum',
							collection: ['com.example.thread', 'com.example.reply'],
							action: ['read', 'create'],
						},
					],
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs).toEqual(
			new Set([
				'com.example.post',
				'com.example.like',
				'com.example.getFeed',
				'com.example.createPost',
				'com.example.forum',
				'com.example.thread',
				'com.example.reply',
			]),
		);
	});

	it('skips wildcards, invalid NSIDs, and self-references in permission sets', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.permissions',
			defs: {
				main: {
					type: 'permission-set',
					permissions: [
						{
							type: 'permission',
							resource: 'repo',
							collection: ['*', 'invalid', 'com.example.permissions', 'com.example.post'],
						},
						{
							type: 'permission',
							resource: 'rpc',
							lxm: ['*', 'not-an-nsid', 'com.example.getFeed'],
							aud: '*',
						},
						{
							type: 'permission',
							resource: 'space',
							spaceType: '*',
							collection: ['*', 'com.example.note'],
						},
						{
							type: 'permission',
							resource: 'space',
							spaceType: 'com.example.group',
						},
						{
							type: 'permission',
							resource: 'unknown',
							collection: ['com.example.ignored'],
						},
					],
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs).toEqual(
			new Set(['com.example.post', 'com.example.getFeed', 'com.example.note', 'com.example.group']),
		);
	});

	it('finds references in spaces', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.forum',
			defs: {
				main: {
					type: 'space',
					key: 'any',
					collections: ['com.example.thread', 'com.example.reply'],
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs).toEqual(new Set(['com.example.thread', 'com.example.reply']));
	});

	it('skips self-references in spaces', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.forum',
			defs: {
				main: {
					type: 'space',
					key: 'any',
					collections: ['com.example.forum', 'com.example.thread'],
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs).toEqual(new Set(['com.example.thread']));
	});

	it('finds references when specifying a specific defId', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: 'com.example.data#main' },
					},
				},
				other: {
					type: 'object',
					properties: {
						user: { type: 'ref', ref: 'com.example.user#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc, 'other');
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.user#main')).toBe(true);
		expect(refs.has('com.example.data#main')).toBe(false);
	});

	it('deduplicates external references', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						user1: { type: 'ref', ref: 'com.example.user#main' },
						user2: { type: 'ref', ref: 'com.example.user#main' },
						user3: { type: 'ref', ref: 'com.example.user#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.user#main')).toBe(true);
	});

	it('handles complex nested circular references with external refs', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						tree: { type: 'ref', ref: '#treeNode' },
					},
				},
				treeNode: {
					type: 'object',
					properties: {
						value: { type: 'string' },
						children: {
							type: 'array',
							items: { type: 'ref', ref: '#treeNode' },
						},
						metadata: { type: 'ref', ref: 'com.example.metadata#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.metadata#main')).toBe(true);
	});

	it('handles missing definition gracefully', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: '#nonExistent' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(0);
	});

	it('skips refs with invalid NSIDs', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						bad1: { type: 'ref', ref: 'not-an-nsid#main' },
						bad2: { type: 'ref', ref: 'garbage' },
						bad3: { type: 'ref', ref: 'lex:at.inlay.defs#main' },
						good: { type: 'ref', ref: 'com.example.valid#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.valid#main')).toBe(true);
	});

	it('skips refs with invalid fragments', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						empty: { type: 'ref', ref: 'com.example.valid#' },
						numeric: { type: 'ref', ref: 'com.example.valid#123' },
						doubleHash: { type: 'ref', ref: 'com.example.valid#foo#bar' },
						hyphen: { type: 'ref', ref: 'com.example.valid#foo-bar' },
						good: { type: 'ref', ref: 'com.example.valid#foo_bar' },
					},
				},
			},
		};

		expect(findExternalReferences(doc)).toEqual(new Set(['com.example.valid#foo_bar']));
	});

	it('skips union refs with invalid NSIDs', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						item: {
							type: 'union',
							refs: ['invalid', 'also-invalid#foo', 'lex:at.inlay.defs#main', 'com.example.valid#main'],
							closed: false,
						},
					},
				},
			},
		};

		const refs = findExternalReferences(doc);
		expect(refs.size).toBe(1);
		expect(refs.has('com.example.valid#main')).toBe(true);
	});

	it('handles non-existent defId parameter', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						data: { type: 'ref', ref: 'com.example.data#main' },
					},
				},
			},
		};

		const refs = findExternalReferences(doc, 'nonExistent');
		expect(refs.size).toBe(0);
	});

	it('treats bare self-NSID references as internal main references', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						user: { type: 'ref', ref: 'com.example.user#main' },
					},
				},
				other: {
					type: 'object',
					properties: {
						self: { type: 'ref', ref: 'com.example.test' },
					},
				},
			},
		};

		expect(findExternalReferences(doc)).toEqual(new Set(['com.example.user#main']));
		expect(findExternalReferences(doc, 'other')).toEqual(new Set(['com.example.user#main']));
	});

	it('ignores Object.prototype property names as defIds', () => {
		const doc: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.test',
			defs: {
				main: {
					type: 'object',
					properties: {
						proto: { type: 'ref', ref: '#toString' },
					},
				},
			},
		};

		expect(findExternalReferences(doc, 'main').size).toBe(0);
		expect(findExternalReferences(doc, 'toString').size).toBe(0);
	});
});
