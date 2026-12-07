import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { LexiconDoc } from '@atcute/lexicon-doc';

import { afterEach, describe, expect, it } from 'vitest';

import {
	LOCKFILE_FILENAME,
	LOCKFILE_VERSION,
	computeLexiconCid,
	matchesGlobPatterns,
	readLockfile,
	serializeLockfile,
	stripLexiconType,
} from './lockfile.ts';

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lex-cli-lockfile-test-'));
	tempDirs.push(dir);
	return dir;
};

afterEach(async () => {
	while (tempDirs.length > 0) {
		await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
	}
});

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
		const base: LexiconDoc = {
			lexicon: 1,
			id: 'com.example.item',
			defs: { main: { type: 'object', properties: { text: { type: 'string' } } } },
		};
		const withType = { ...base, $type: 'com.atproto.lexicon.schema' } as LexiconDoc;

		expect(await computeLexiconCid(base)).not.toBe(await computeLexiconCid(withType));
		expect(await computeLexiconCid(stripLexiconType(withType))).toBe(await computeLexiconCid(base));
		// original object is not mutated
		expect('$type' in withType).toBe(true);
	});
});

describe('readLockfile and serializeLockfile', () => {
	it('returns exists=false when lockfile is absent', async () => {
		const root = await createTempDir();
		const res = await readLockfile(root);
		expect(res.exists).toBe(false);
		expect(res.lockfile).toBeUndefined();
		expect(res.diagnostics).toEqual([]);
	});

	it('serializes deterministically and round-trips through readLockfile', async () => {
		const root = await createTempDir();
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

		await fs.writeFile(path.join(root, LOCKFILE_FILENAME), text);
		const read = await readLockfile(root);
		expect(read.exists).toBe(true);
		expect(read.diagnostics).toEqual([]);
		expect(Object.keys(read.lockfile!.dependencies)).toEqual(['com.alpha.item', 'org.zebra.item']);
		expect(read.lockfile!.dependencies['org.zebra.item']?.requiredBy).toEqual([
			'com.example.a',
			'com.example.b',
		]);
	});

	it('reports lockfile_invalid on invalid schema', async () => {
		const root = await createTempDir();
		await fs.writeFile(path.join(root, LOCKFILE_FILENAME), JSON.stringify({ version: 99, dependencies: {} }));
		const read = await readLockfile(root);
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
