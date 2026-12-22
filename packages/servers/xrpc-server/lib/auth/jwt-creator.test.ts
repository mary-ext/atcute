import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import { fromBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createServiceJwt } from './jwt-creator.ts';

afterEach(() => {
	vi.useRealTimers();
});

describe('createServiceJwt()', () => {
	it.each([
		['ES256K', Secp256k1PrivateKeyExportable],
		['ES256', P256PrivateKeyExportable],
	])('creates a token signed with %s', async (alg, PrivateKey) => {
		const keypair = await PrivateKey.createKeypair();
		const jwt = await createServiceJwt({
			keypair,
			issuer: 'did:web:issuer.example.com',
			audience: 'did:web:audience.example.com',
			lxm: 'com.example.method',
			issuedAt: 1_700_000_000,
			expiresIn: 90,
		});

		const [header, payload, signature] = jwt.split('.');

		expect(JSON.parse(decodeUtf8From(fromBase64Url(header!)))).toEqual({ typ: 'JWT', alg });
		expect(JSON.parse(decodeUtf8From(fromBase64Url(payload!)))).toEqual({
			iss: 'did:web:issuer.example.com',
			aud: 'did:web:audience.example.com',
			lxm: 'com.example.method',
			iat: 1_700_000_000,
			exp: 1_700_000_090,
			jti: expect.stringMatching(/^[\w-]{24}$/),
		});
		expect(await keypair.verify(fromBase64Url(signature!), encodeUtf8(`${header}.${payload}`))).toBe(true);
	});

	it('creates tokens lasting a minute from now by default', async () => {
		vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_999 });

		const jwt = await createServiceJwt({
			keypair: await P256PrivateKeyExportable.createKeypair(),
			issuer: 'did:web:issuer.example.com',
			audience: 'did:web:audience.example.com',
			lxm: 'com.example.method',
		});

		expect(JSON.parse(decodeUtf8From(fromBase64Url(jwt.split('.')[1]!)))).toMatchObject({
			iat: 1_700_000_000,
			exp: 1_700_000_060,
		});
	});
});
