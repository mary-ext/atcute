import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { tamperJwt } from '../_test-util/jwt.ts';
import type { EcPrivateJwk } from '../jwk/index.ts';

import { generateDpopKey } from './generate-key.ts';
import { createDpopProofSigner } from './proof.ts';
import type { DpopPrivateJwk } from './types.ts';
import { DpopVerifyError, verifyDpopProof } from './verify.ts';

const NOW = new Date('2026-01-01T00:00:00Z').getTime();
const TARGET = { method: 'POST', url: 'https://server.example.com/token' };

const expectRejection = async (
	promise: Promise<unknown>,
	code: DpopVerifyError['code'],
	message: string,
): Promise<void> => {
	const err = await promise.catch((e: unknown) => e);

	expect(err).toBeInstanceOf(DpopVerifyError);
	expect(err).toMatchObject({ code, message: expect.stringContaining(message) });
};

let key: DpopPrivateJwk;
let proof: string;

beforeAll(async () => {
	key = await generateDpopKey();
});

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'], now: NOW });
	proof = await createDpopProofSigner(key)(TARGET.method, TARGET.url, 'nonce-1');
});

afterEach(() => {
	vi.useRealTimers();
});

it('verifies the example proof of RFC 9449', async () => {
	// https://datatracker.ietf.org/doc/html/rfc9449#figure-2
	const example =
		'eyJ0eXAiOiJkcG9wK2p3dCIsImFsZyI6IkVTMjU2IiwiandrIjp7Imt0eSI6IkVDIiwieCI6Imw4dEZyaHgtMzR0VjNoUklDUkRZOXpDa0RscEJoRjQyVVFVZldWQVdCRnMiLCJ5IjoiOVZFNGpmX09rX282NHpiVFRsY3VOSmFqSG10NnY5VERWclUwQ2R2R1JEQSIsImNydiI6IlAtMjU2In19.eyJqdGkiOiItQndDM0VTYzZhY2MybFRjIiwiaHRtIjoiUE9TVCIsImh0dSI6Imh0dHBzOi8vc2VydmVyLmV4YW1wbGUuY29tL3Rva2VuIiwiaWF0IjoxNTYyMjYyNjE2fQ.2-GxA6T8lP4vfrg8v-FdWP0A0zdrj8igiMLvqRMUvwnQg4PtFLbdLXiOSsX0x7NVY-FNyJK70nfbV37xRZT3Lg';
	vi.setSystemTime(1562262616 * 1_000);

	const result = await verifyDpopProof(example, TARGET);

	expect(result.claims.jti).toBe('-BwC3ESc6acc2lTc');
	// https://datatracker.ietf.org/doc/html/rfc9449#section-6.1
	expect(result.jkt).toBe('0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I');
});

it('returns the claims of our own proofs, and never sends the private key along', async () => {
	const { claims, jwk } = await verifyDpopProof(proof, TARGET);

	expect(claims).toMatchObject({ htm: 'POST', htu: TARGET.url, iat: NOW / 1_000, nonce: 'nonce-1' });
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- generated as ES256
	expect(jwk).toMatchObject({ kty: 'EC', crv: 'P-256', x: (key as EcPrivateJwk).x });
	expect(jwk).not.toHaveProperty('d');
});

describe('rejects', () => {
	it.each([null, undefined, ''])('a missing proof (%s)', async (header) => {
		await expectRejection(verifyDpopProof(header, TARGET), 'missing', 'missing dpop header');
	});

	it.each<[name: string, edit: (proof: string) => string, message: string]>([
		['fewer than three segments', (jwt) => jwt.split('.').slice(0, 2).join('.'), 'invalid dpop proof format'],
		['a header that is not JSON', (jwt) => jwt.replace(/^[^.]+/, 'AAAA'), 'invalid dpop header'],
		['another type of JWT', (jwt) => tamperJwt(jwt, { header: { typ: 'JWT' } }), 'invalid dpop header'],
		['an unsigned JWT', (jwt) => tamperJwt(jwt, { header: { alg: 'none' } }), 'invalid dpop header'],
		[
			'a header without a key',
			(jwt) => tamperJwt(jwt, { header: { jwk: undefined } }),
			'invalid dpop header',
		],
		[
			'a symmetric key',
			(jwt) => tamperJwt(jwt, { header: { alg: 'HS256', jwk: { kty: 'oct', k: 'AAAA' } } }),
			'invalid dpop header',
		],
		[
			'an unsupported algorithm',
			(jwt) => tamperJwt(jwt, { header: { alg: 'ES256K' } }),
			'unsupported dpop alg',
		],
		[
			'an algorithm that does not fit the key',
			(jwt) => tamperJwt(jwt, { header: { alg: 'RS256' } }),
			'signature verification failed',
		],
		[
			'a payload changed after signing',
			(jwt) => tamperJwt(jwt, { payload: { jti: 'another' } }),
			'signature verification failed',
		],
	])('%s', async (_name, edit, message) => {
		await expectRejection(verifyDpopProof(edit(proof), TARGET), 'invalid', message);
	});

	it('a signature made by a key other than the embedded one', async () => {
		const { x, y } = await generateDpopKey().then((jwk) => {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- generated as ES256
			return jwk as EcPrivateJwk;
		});
		const forged = tamperJwt(proof, { header: { jwk: { kty: 'EC', crv: 'P-256', x, y } } });

		await expectRejection(verifyDpopProof(forged, TARGET), 'invalid', 'signature verification failed');
	});

	it.each([
		['method', { ...TARGET, method: 'GET' }, 'htm mismatch'],
		['URL', { ...TARGET, url: 'https://evil.example.com/token' }, 'htu mismatch'],
	])('a proof for another %s', async (_name, target, message) => {
		await expectRejection(verifyDpopProof(proof, target), 'invalid', message);
	});
});

describe('clock skew', () => {
	it.each([
		['the default', undefined, 60],
		['a custom one', 5, 5],
	])('is allowed in both directions, up to %s', async (_name, maxClockSkew, seconds) => {
		const options = { ...TARGET, maxClockSkew };

		for (const direction of [1, -1]) {
			vi.setSystemTime(NOW + direction * seconds * 1_000);
			await expect(verifyDpopProof(proof, options)).resolves.toBeDefined();
		}

		vi.setSystemTime(NOW + (seconds + 1) * 1_000);
		await expect(verifyDpopProof(proof, options)).rejects.toMatchObject({ code: 'expired' });

		vi.setSystemTime(NOW - (seconds + 1) * 1_000);
		await expect(verifyDpopProof(proof, options)).rejects.toMatchObject({
			code: 'invalid',
			message: 'dpop proof issued in the future',
		});
	});
});

describe('nonce', () => {
	it('is handed to the check', async () => {
		const nonce = { check: async (value: string) => value === 'nonce-1' };

		await expect(verifyDpopProof(proof, { ...TARGET, nonce })).resolves.toBeDefined();
	});

	it.each([
		['refused by the check', 'stale-nonce'],
		['absent', undefined],
	])('is asked for when it is %s', async (_name, presented) => {
		const nonce = { check: (value: string) => value === 'nonce-1' };
		const signed = await createDpopProofSigner(key)(TARGET.method, TARGET.url, presented);

		await expect(verifyDpopProof(signed, { ...TARGET, nonce })).rejects.toMatchObject({
			code: 'nonce_required',
		});
	});
});
