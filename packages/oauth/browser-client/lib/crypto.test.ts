import { verifyDpopProof } from '@atcute/oauth-crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { decodeJwtSegment } from './_test-util/harness.ts';
import {
	createDpopProofSigner,
	generateDpopKey,
	generatePkce,
	randomBase64Url,
	sha256Base64Url,
} from './crypto.ts';

describe('crypto', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('generates base64url random strings of expected length without padding', () => {
		const a = randomBase64Url(18);
		const b = randomBase64Url(18);

		expect(a).toHaveLength(24);
		expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(a).not.toBe(b);
	});

	it('computes SHA-256 base64url digests matching RFC 7636 Appendix B test vector', async () => {
		const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
		const expectedChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

		expect(await sha256Base64Url(verifier)).toBe(expectedChallenge);
	});

	it('generates valid S256 PKCE pairs', async () => {
		const pkce = await generatePkce();
		expect(pkce.method).toBe('S256');
		expect(pkce.verifier.length).toBeGreaterThanOrEqual(43);
		expect(pkce.verifier.length).toBeLessThanOrEqual(128);
		expect(pkce.challenge).toBe(await sha256Base64Url(pkce.verifier));
	});

	it('generates ES256 keys and signs cryptographically verifiable DPoP proofs', async () => {
		const jwk = await generateDpopKey();
		expect(jwk.kty).toBe('EC');
		expect(jwk.crv).toBe('P-256');
		expect(jwk.alg).toBe('ES256');
		expect(jwk.x).toBeTruthy();
		expect(jwk.y).toBeTruthy();
		expect(jwk.d).toBeTruthy();

		// simulate a localStorage JSON round-trip (new object reference)
		const parsed = JSON.parse(JSON.stringify(jwk));
		const sign = createDpopProofSigner(parsed);
		const ath = await sha256Base64Url('my-access-token');
		const jwt = await sign('POST', 'https://pds.example.com/xrpc/test', 'nonce-123', ath);

		const parts = jwt.split('.');
		expect(parts).toHaveLength(3);

		const header = decodeJwtSegment(parts[0]!);
		const payload = decodeJwtSegment(parts[1]!);
		expect(header).toEqual({
			alg: 'ES256',
			typ: 'dpop+jwt',
			jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y },
		});
		expect(header.jwk.d).toBeUndefined();
		expect(payload).toMatchObject({
			htm: 'POST',
			htu: 'https://pds.example.com/xrpc/test',
			nonce: 'nonce-123',
			ath,
		});
		expect(typeof payload.iat).toBe('number');
		expect(typeof payload.jti).toBe('string');

		await expect(
			verifyDpopProof(jwt, { method: 'POST', url: 'https://pds.example.com/xrpc/test' }),
		).resolves.toBeDefined();
	});

	it('omits optional nonce/ath claims when undefined and produces unique jti per proof', async () => {
		const jwk = await generateDpopKey();
		const sign = createDpopProofSigner(jwk);

		const p1 = decodeJwtSegment((await sign('GET', 'https://pds.example.com/xrpc/a')).split('.')[1]!);
		const p2 = decodeJwtSegment((await sign('GET', 'https://pds.example.com/xrpc/a')).split('.')[1]!);

		expect('nonce' in p1).toBe(false);
		expect('ath' in p1).toBe(false);
		expect(p1.jti).not.toBe(p2.jti);
	});

	it('caches imported keys, importing them again once evicted', async () => {
		const jwk = await generateDpopKey();
		// what comes back from localStorage is another object
		const signWithCopy = () => createDpopProofSigner({ ...jwk })('GET', 'https://pds.example.com/xrpc/test');
		const importKey = vi.spyOn(crypto.subtle, 'importKey');

		await signWithCopy();
		expect(importKey).not.toHaveBeenCalled();

		for (let idx = 0; idx < 35; idx++) {
			await generateDpopKey();
		}

		const jwt = await signWithCopy();
		expect(importKey).toHaveBeenCalledOnce();
		await expect(
			verifyDpopProof(jwt, { method: 'GET', url: 'https://pds.example.com/xrpc/test' }),
		).resolves.toBeDefined();
	});

	it('throws a descriptive error when crypto.subtle is unavailable', async () => {
		vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });

		const message = 'SubtleCrypto API is unavailable, a secure context is required';
		await expect(sha256Base64Url('test')).rejects.toThrow(message);
		await expect(generatePkce()).rejects.toThrow(message);
		await expect(generateDpopKey()).rejects.toThrow(message);

		const sign = createDpopProofSigner({
			kty: 'EC',
			crv: 'P-256',
			alg: 'ES256',
			x: 'x',
			y: 'y',
			d: 'd',
		});
		await expect(sign('GET', 'https://pds.example.com/xrpc/test')).rejects.toThrow(message);
	});
});
