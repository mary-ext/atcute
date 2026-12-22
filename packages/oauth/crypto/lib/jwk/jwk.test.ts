import { describe, expect, it } from 'vitest';

import { generateClientAssertionKey, importClientAssertionPkcs8 } from '../client-assertion/index.ts';

import { computeJktFromJwk, derivePublicJwk, exportPkcs8PrivateKey } from './index.ts';

describe('derivePublicJwk()', () => {
	it('keeps the lifecycle fields, but not the private scalar', async () => {
		const key = await generateClientAssertionKey('k1');
		const lifecycle = {
			nbf: 1_700_000_000,
			exp: 1_800_000_000,
			revoked: { revoked_at: 1_750_000_000, reason: 'rotated' },
		};

		const plain = derivePublicJwk(key, key.kid, key.alg);
		expect(plain).toMatchObject({ kty: 'EC', crv: 'P-256', kid: 'k1', alg: 'ES256', use: 'sig' });
		expect(plain).not.toHaveProperty('d');
		expect(plain).toMatchObject({ nbf: undefined, exp: undefined, revoked: undefined });

		expect(derivePublicJwk({ ...key, ...lifecycle }, key.kid, key.alg)).toEqual({ ...plain, ...lifecycle });
	});
});

describe('computeJktFromJwk()', () => {
	it.each([
		[
			// https://datatracker.ietf.org/doc/html/rfc7638#section-3.1
			'RSA',
			{
				kty: 'RSA',
				n: '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw',
				e: 'AQAB',
				alg: 'RS256',
				kid: '2011-04-29',
			},
			'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs',
		],
		[
			// https://datatracker.ietf.org/doc/html/rfc9449#section-6.1
			'EC',
			{
				kty: 'EC',
				crv: 'P-256',
				x: 'l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs',
				y: '9VE4jf_Ok_o64zbTTlcuNJajHmt6v9TDVrU0CdvGRDA',
				kid: 'ignored',
			},
			'0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I',
		],
	] as const)('matches the RFC example for %s keys', async (_name, jwk, expected) => {
		expect(await computeJktFromJwk(jwk)).toBe(expected);
	});
});

describe('PKCS#8', () => {
	it('round-trips a key', async () => {
		const key = await generateClientAssertionKey('k1', 'ES384');

		const pem = await exportPkcs8PrivateKey(key);
		expect(pem).toMatch(
			/^-----BEGIN PRIVATE KEY-----\n(?:[A-Za-z0-9+/=]{1,64}\n)+-----END PRIVATE KEY-----\n$/,
		);

		expect(await importClientAssertionPkcs8(pem, { kid: 'k2', alg: 'ES384' })).toEqual({ ...key, kid: 'k2' });
	});

	it('refuses other PEM documents', async () => {
		await expect(
			importClientAssertionPkcs8('-----BEGIN EC PRIVATE KEY-----\n-----END EC PRIVATE KEY-----', {
				kid: 'k1',
				alg: 'ES256',
			}),
		).rejects.toThrow('invalid pkcs8 pem');
	});
});
