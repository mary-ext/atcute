import type { LexiconDoc } from '@atcute/lexicon-doc';

import { describe, expect, it } from 'vitest';

import { makeDoc } from './_test-util/lexicons.ts';
import { createProject } from './_test-util/project.ts';
import {
	LOCKFILE_FILENAME,
	LOCKFILE_VERSION,
	computeLexiconCid,
	matchesGlobPatterns,
	readLockfile,
	serializeLockfile,
	stripLexiconType,
} from './lockfile.ts';

describe('computeLexiconCid and stripLexiconType', () => {
	it('produces identical CIDs regardless of key or set-like array ordering', async () => {
		const docA: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.post',
			defs: {
				main: {
					type: 'object',
					required: ['b', 'a'],
					properties: {
						a: { type: 'string', enum: ['z', 'a', 'm'] },
						b: { type: 'string' },
					},
				},
			},
		};

		const docB: LexiconDoc = {
			defs: {
				main: {
					properties: {
						b: { type: 'string' },
						a: { enum: ['m', 'z', 'a'], type: 'string' },
					},
					required: ['a', 'b'],
					type: 'object',
				},
			},
			id: 'com.example.post',
			lexicon: 1,
		};

		expect(await computeLexiconCid(docA)).toBe(await computeLexiconCid(docB));
	});

	it('produces a different CID when content or $type differs', async () => {
		const base = makeDoc('com.example.item');
		const withType = { ...base, $type: 'com.atproto.lexicon.schema' } as LexiconDoc;

		expect(await computeLexiconCid(base)).not.toBe(await computeLexiconCid(withType));
		expect(await computeLexiconCid(stripLexiconType(withType))).toBe(await computeLexiconCid(base));
		// original object is not mutated
		expect('$type' in withType).toBe(true);
	});
});

describe('readLockfile and serializeLockfile', () => {
	it('returns exists=false when lockfile is absent', async () => {
		await using project = await createProject();
		const res = await readLockfile(project.root);
		expect(res.exists).toBe(false);
		expect(res.lockfile).toBeUndefined();
		expect(res.diagnostics).toEqual([]);
	});

	it('serializes deterministically and round-trips through readLockfile', async () => {
		await using project = await createProject();
		const text = serializeLockfile({
			version: LOCKFILE_VERSION,
			dependencies: {
				'org.zebra.item': {
					type: 'atproto',
					uri: 'at://did:plc:ewvi7nxzyoun6zhxrhs64oiz/com.atproto.lexicon.schema/org.zebra.item',
					authority: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
					recordCid: 'bafyreirecord',
					cid: 'bafyreilocal',
					requiredBy: ['com.example.b', 'com.example.a', 'com.example.a'],
				},
				'com.alpha.item': {
					type: 'git',
					remote: 'https://example.com/repo.git',
					rev: 'abc123',
					path: 'lexicons/com/alpha/item.json',
					cid: 'bafyreigit',
				},
			},
		});

		await project.write(LOCKFILE_FILENAME, text);
		const read = await readLockfile(project.root);
		expect(read.exists).toBe(true);
		expect(read.diagnostics).toEqual([]);
		expect(Object.keys(read.lockfile!.dependencies)).toEqual(['com.alpha.item', 'org.zebra.item']);
		expect(read.lockfile!.dependencies['org.zebra.item']?.requiredBy).toEqual([
			'com.example.a',
			'com.example.b',
		]);
	});

	it('reports lockfile_invalid on invalid schema', async () => {
		await using project = await createProject();
		await project.write(LOCKFILE_FILENAME, { version: 99, dependencies: {} });
		const read = await readLockfile(project.root);
		expect(read.exists).toBe(true);
		expect(read.lockfile).toBeUndefined();
		expect(read.diagnostics.some((d) => d.code === 'lockfile_invalid')).toBe(true);
	});
});

describe('matchesGlobPatterns', () => {
	it('supports positive and negated patterns and normalizes backslashes', () => {
		const patterns = ['lexicons/**/*.json', '!lexicons/com/atproto/**'];
		expect(matchesGlobPatterns('lexicons/app/bsky/feed/post.json', patterns)).toBe(true);
		expect(matchesGlobPatterns('lexicons\\app\\bsky\\feed\\post.json', patterns)).toBe(true);
		expect(matchesGlobPatterns('lexicons/com/atproto/repo/strongRef.json', patterns)).toBe(false);
		expect(matchesGlobPatterns('other/foo.json', patterns)).toBe(false);
	});
});
