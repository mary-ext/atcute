import { beforeAll, describe, expect, it } from 'vitest';

import { decodeJwt, tamperJwt } from '../_test-util/jwt.ts';
import { generateDpopKey } from '../dpop/index.ts';
import { getImportAlgorithm } from '../internal/crypto.ts';
import { type PrivateJwk, type SigningAlgorithm, derivePublicJwk } from '../jwk/index.ts';
import { verifyJwt } from '../jwt/index.ts';

import { createClientAssertion, generateClientAssertionKey } from './index.ts';

const CLIENT = { client_id: 'https://app.example.com/client.json', aud: 'https://auth.example.com' };

const importPublicKey = async (jwk: PrivateJwk, alg: SigningAlgorithm): Promise<CryptoKey> => {
	return await crypto.subtle.importKey('jwk', derivePublicJwk(jwk), getImportAlgorithm(alg), false, [
		'verify',
	]);
};

describe('createClientAssertion()', () => {
	it('sets the claims of RFC 7523, for one minute', async () => {
		const key = await generateClientAssertionKey('k1');

		const first = decodeJwt(await createClientAssertion({ ...CLIENT, key }));
		const second = decodeJwt(await createClientAssertion({ ...CLIENT, key, jkt: 'thumbprint' }));

		expect(first.header).toEqual({ alg: 'ES256', kid: 'k1' });
		expect(first.payload).toEqual({
			iss: CLIENT.client_id,
			sub: CLIENT.client_id,
			aud: CLIENT.aud,
			jti: expect.any(String),
			iat: expect.any(Number),
			exp: first.payload.iat + 60,
		});
		expect(second.payload.jti).not.toBe(first.payload.jti);
		expect(second.payload.cnf).toEqual({ jkt: 'thumbprint' });
	});
});

describe('signing', () => {
	let rsaKey: PrivateJwk;

	beforeAll(async () => {
		// generating RSA keys is slow, and the same one works for every RSA algorithm
		rsaKey = await generateDpopKey(['RS256']);
	});

	it.each<SigningAlgorithm>([
		'ES256',
		'ES384',
		'ES512',
		'PS256',
		'PS384',
		'PS512',
		'RS256',
		'RS384',
		'RS512',
	])('works with %s', async (alg) => {
		const key = alg.startsWith('ES')
			? await generateClientAssertionKey('k1', alg)
			: { ...rsaKey, kid: 'k1', alg };
		const publicKey = await importPublicKey(key, alg);

		const jwt = await createClientAssertion({ ...CLIENT, key });

		await expect(verifyJwt(jwt, { key: publicKey, alg })).resolves.toMatchObject({ aud: CLIENT.aud });
		await expect(
			verifyJwt(tamperJwt(jwt, { payload: { aud: 'https://evil.example.com' } }), { key: publicKey, alg }),
		).rejects.toThrow('invalid jwt signature');
	});
});

describe('verifyJwt()', () => {
	it.each<[name: string, edit: (jwt: string) => string, message: string]>([
		['too many segments', (jwt) => `${jwt}.extra`, 'invalid jwt format'],
		['another algorithm', (jwt) => tamperJwt(jwt, { header: { alg: 'none' } }), 'invalid jwt alg'],
		['another type', (jwt) => tamperJwt(jwt, { header: { typ: 'at+jwt' } }), 'invalid jwt typ'],
	])('rejects %s', async (_name, edit, message) => {
		const key = await generateClientAssertionKey('k1');
		const publicKey = await importPublicKey(key, 'ES256');
		const jwt = edit(await createClientAssertion({ ...CLIENT, key }));

		await expect(verifyJwt(jwt, { key: publicKey, alg: 'ES256', typ: 'JWT' })).rejects.toThrow(message);
	});
});
