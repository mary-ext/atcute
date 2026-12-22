import {
	createDpopProofSigner,
	generateClientAssertionKey,
	generateDpopKey,
	verifyJwt,
} from '@atcute/oauth-crypto';
import { Keyset } from '@atcute/oauth-keyset';
import { CLIENT_ASSERTION_TYPE_JWT_BEARER } from '@atcute/oauth-types';

import { afterEach, assert, describe, expect, it, vi } from 'vitest';

import {
	ClientAssertionBackend,
	type ClientAssertionBackendOptions,
	type VerifiedDpop,
	isValidAud,
} from './backend.ts';
import { MemoryDpopNonceProvider } from './nonce.ts';

const CLIENT_ID = 'https://client.example/oauth-client-metadata.json';
const ENDPOINT = 'https://client.example/oauth/client-assertion';
const AUD = 'https://pds.example';

afterEach(() => {
	vi.useRealTimers();
});

const setup = async (options?: Partial<ClientAssertionBackendOptions>) => {
	const keyset = new Keyset([await generateClientAssertionKey('key-1')]);
	const backend = new ClientAssertionBackend({ clientId: CLIENT_ID, endpoint: ENDPOINT, keyset, ...options });
	const signProof = createDpopProofSigner(await generateDpopKey());

	/** verifies a proof the backend is expected to accept */
	const verify = async (nonce?: string): Promise<VerifiedDpop> => {
		const result = await backend.verify({ dpopProof: await signProof('POST', ENDPOINT, nonce) });
		assert(result.ok);
		return result.verified;
	};

	return { backend, keyset, signProof, verify };
};

describe('issue()', () => {
	it('mints an assertion bound to the key of the proof', async () => {
		const { backend, keyset, verify } = await setup();
		const verified = await verify();

		const issued = await backend.issue(verified, { aud: AUD });
		expect(issued).toMatchObject({
			clientAssertionType: CLIENT_ASSERTION_TYPE_JWT_BEARER,
			clientId: CLIENT_ID,
			expiresIn: 60,
		});

		const publicKey = await crypto.subtle.importKey(
			'jwk',
			keyset.publicJwks.keys[0]!,
			{ name: 'ECDSA', namedCurve: 'P-256' },
			false,
			['verify'],
		);
		const claims = await verifyJwt(issued.clientAssertion, { key: publicKey, alg: 'ES256' });
		expect(claims).toMatchObject({ iss: CLIENT_ID, sub: CLIENT_ID, aud: AUD, cnf: { jkt: verified.jkt } });
		expect(Number(claims.exp) - Number(claims.iat)).toBe(issued.expiresIn);
	});

	it('refuses an audience that is not an issuer', async () => {
		const { backend, verify } = await setup();

		await expect(backend.issue(await verify(), { aud: 'not a url' })).rejects.toThrow('invalid aud');
	});
});

describe('verify()', () => {
	it.each([
		['a missing proof', null, 'missing'],
		['a malformed proof', 'not-a-proof', 'invalid'],
	])('rejects %s', async (_name, dpopProof, reason) => {
		const { backend } = await setup();

		expect(await backend.verify({ dpopProof })).toEqual({ ok: false, reason });
	});

	it.each([
		['method', 'GET', ENDPOINT],
		['URL', 'POST', 'https://evil.example/cab'],
	])('rejects a proof for another %s', async (_name, method, url) => {
		const { backend, signProof } = await setup();

		const dpopProof = await signProof(method, url);
		expect(await backend.verify({ dpopProof })).toEqual({ ok: false, reason: 'invalid' });
	});

	it('rejects a proof older than the clock skew allows', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		const { backend, signProof } = await setup({ maxClockSkew: 5 });
		const dpopProof = await signProof('POST', ENDPOINT);

		vi.setSystemTime(Date.now() + 5_000);
		expect(await backend.verify({ dpopProof })).toMatchObject({ ok: true });

		vi.setSystemTime(Date.now() + 1_000);
		expect(await backend.verify({ dpopProof })).toEqual({ ok: false, reason: 'expired' });
	});

	it('asks for a nonce when configured to, and takes each only once', async () => {
		const { backend, signProof, verify } = await setup({ nonces: new MemoryDpopNonceProvider() });
		const challenge = async (nonce?: string): Promise<string> => {
			const result = await backend.verify({ dpopProof: await signProof('POST', ENDPOINT, nonce) });
			assert(!result.ok && result.reason === 'nonce_required');
			return result.nonce;
		};

		const nonce = await challenge();
		await expect(verify(nonce)).resolves.toBeDefined();
		await expect(challenge(nonce)).resolves.not.toBe(nonce);
	});
});

it.each(['?a=1', '#fragment'])('refuses an endpoint ending in %s', async (suffix) => {
	await expect(setup({ endpoint: ENDPOINT + suffix })).rejects.toThrow(
		'must not contain a query or fragment',
	);
});

it.each([
	[AUD, true],
	['http://localhost:2583', true],
	['not a url', false],
	['https://pds.example/', false],
])('isValidAud(%o) is %s', (aud, expected) => {
	expect(isValidAud(aud)).toBe(expected);
});
