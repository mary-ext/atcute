import type { ClientAssertionPrivateJwk } from '@atcute/oauth-crypto';

import { describe, expect, it } from 'vitest';

import { Keyset } from './keyset.ts';

const NOW_S = 1_700_000_000;
const currentDate = new Date(NOW_S * 1_000);

const makeKey = (kid: string, extra?: Partial<ClientAssertionPrivateJwk>): ClientAssertionPrivateJwk => {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- spreading a partial union
	return {
		kty: 'EC',
		crv: 'P-256',
		x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
		y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
		d: 'jpsQnnGQmL-YBIffH1BSy6-_DoR3r6H3f4vN7d9x8Y0',
		alg: 'ES256',
		kid,
		...extra,
	} as ClientAssertionPrivateJwk;
};

const kids = (keys: Iterable<ClientAssertionPrivateJwk>): string[] => Array.from(keys, (key) => key.kid);

describe('constructor', () => {
	it.each([
		['no keys', [], 'at least one key'],
		['duplicate key IDs', [makeKey('a'), makeKey('b'), makeKey('a')], 'duplicate key ID: a'],
	])('rejects %s', (_name, keys, message) => {
		expect(() => new Keyset(keys)).toThrow(message);
	});

	it('is not affected by changes to the array it was given', () => {
		const keys = [makeKey('a')];
		const keyset = new Keyset(keys);
		keys.push(makeKey('b'));

		expect(kids(keyset)).toEqual(['a']);
		expect(keyset.size).toBe(1);
	});
});

describe('publicJwks', () => {
	it('lists every key without its private scalar, including retired ones', () => {
		const revoked = { revoked_at: NOW_S };
		const { keys } = new Keyset([makeKey('active'), makeKey('revoked', { revoked })]).publicJwks;

		expect(keys).toMatchObject([
			{ kid: 'active', alg: 'ES256', use: 'sig' },
			{ kid: 'revoked', revoked },
		]);
		for (const key of keys) {
			expect(key).not.toHaveProperty('d');
		}
	});
});

describe('list()', () => {
	it('orders keys by algorithm preference, then by insertion', () => {
		const keyset = new Keyset([
			makeKey('rs256', { alg: 'RS256' }),
			makeKey('es512', { alg: 'ES512' }),
			makeKey('ps256', { alg: 'PS256' }),
			makeKey('es256-a'),
			makeKey('es256-b'),
		]);

		expect(kids(keyset.list())).toEqual(['es256-a', 'es256-b', 'es512', 'ps256', 'rs256']);
		// iterating the keyset itself doesn't
		expect(kids(keyset)[0]).toBe('rs256');
	});

	it.each([
		[{ kid: 'b' }, ['b']],
		[{ kid: 'missing' }, []],
		[{ alg: 'ES384' }, ['b', 'c']],
		[{ alg: ['ES256', 'RS256'] }, ['a']],
		[{ kid: 'a', alg: 'ES384' }, []],
	])('filters by %o', (options, expected) => {
		const keyset = new Keyset([makeKey('a'), makeKey('b', { alg: 'ES384' }), makeKey('c', { alg: 'ES384' })]);

		expect(kids(keyset.list(options))).toEqual(expected);
	});

	// `nbf` is inclusive and `exp` is exclusive
	const lifecycle = new Keyset([
		makeKey('active', { nbf: NOW_S - 1, exp: NOW_S + 1 }),
		makeKey('starting-now', { nbf: NOW_S }),
		makeKey('future', { nbf: NOW_S + 10 }),
		makeKey('expired-now', { exp: NOW_S }),
		makeKey('expired', { exp: NOW_S - 10 }),
		makeKey('revoked', { revoked: { revoked_at: NOW_S } }),
	]);

	it.each([
		['active keys by default', {}, ['active', 'starting-now']],
		['revoked keys if allowed', { allowRevoked: true }, ['active', 'starting-now', 'revoked']],
		[
			'keys within the clock tolerance',
			{ clockTolerance: 10 },
			['active', 'starting-now', 'future', 'expired-now'],
		],
		[
			'keys just past the clock tolerance too, once it is raised',
			{ clockTolerance: 11 },
			['active', 'starting-now', 'future', 'expired-now', 'expired'],
		],
		[
			'keys of any age with an infinite tolerance',
			{ clockTolerance: Infinity },
			['active', 'starting-now', 'future', 'expired-now', 'expired'],
		],
	])('yields %s', (_name, options, expected) => {
		expect(kids(lifecycle.list({ currentDate, ...options }))).toEqual(expected);
	});

	it('checks against the current time unless given another', () => {
		const keyset = new Keyset([makeKey('old', { exp: NOW_S })]);

		expect(kids(keyset.list())).toEqual([]);
		expect(kids(keyset.list({ currentDate: new Date(0) }))).toEqual(['old']);
	});
});

describe('find() and get()', () => {
	const keyset = new Keyset([makeKey('rs', { alg: 'RS256' }), makeKey('es')]);

	it('pick the preferred match', () => {
		expect(keyset.find()?.kid).toBe('es');
		expect(keyset.get({ alg: ['RS256'] }).kid).toBe('rs');
	});

	it.each([
		[{ kid: 'missing' }, 'no key found matching: missing'],
		[{ alg: 'ES512' }, 'no key found matching: ES512'],
		[{ alg: ['ES512', 'PS256'] }, 'no key found matching: ES512, PS256'],
	])('differ in how they report a miss for %o', (options, message) => {
		expect(keyset.find(options)).toBeUndefined();
		expect(() => keyset.get(options)).toThrow(message);
	});
});

describe('findForSigning()', () => {
	const keyset = new Keyset([makeKey('es384', { alg: 'ES384' }), makeKey('es256')]);

	it.each([
		['the preferred key among those the server supports', ['ES384', 'ES256'], 'es256'],
		['the only key the server supports', ['ES384'], 'es384'],
		['an ES256 key if the server does not say', undefined, 'es256'],
	])('picks %s', (_name, serverAlgs, kid) => {
		const { key, alg } = keyset.findForSigning(serverAlgs);

		expect(key.kid).toBe(kid);
		expect(alg).toBe(key.alg);
	});

	it.each([
		['the server supports none of its algorithms', keyset, ['RS256']],
		['the only match was revoked', new Keyset([makeKey('a', { revoked: { revoked_at: NOW_S } })]), undefined],
	])('throws if %s', (_name, keys, serverAlgs) => {
		expect(() => keys.findForSigning(serverAlgs)).toThrow('no key found compatible with server algorithms');
	});
});
