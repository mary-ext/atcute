import { createPrivateKey, sign } from 'node:crypto';

import {
	P256PrivateKeyExportable,
	type PrivateKeyExportable,
	Secp256k1PrivateKeyExportable,
} from '@atcute/crypto';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, Nsid } from '@atcute/lexicons';
import type { AtprotoAudience } from '@atcute/lexicons/syntax';
import { fromBase16, fromBase64Url, toBase16, toBase64Url } from '@atcute/multibase';
import { concat, encodeUtf8 } from '@atcute/uint8array';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { didDocument, expectAuthError } from '../_test-util/auth.ts';
import { AuthRequiredError } from '../main/xrpc-error.ts';

import { type ReplayStore, ServiceJwtVerifier, type ServiceJwtVerifierOptions } from './jwt-verifier.ts';

const NOW = 1_700_000_000;

const ISSUER: Did = 'did:web:issuer.example.com';
const AUDIENCE = 'did:web:audience.example.com' satisfies Did;
const SERVICE_AUDIENCE: AtprotoAudience = `${AUDIENCE}#svc`;
const LXM: Nsid = 'com.example.method';

let keypair: PrivateKeyExportable;
let multikey: string;
let otherKeypair: PrivateKeyExportable;
let otherMultikey: string;

beforeAll(async () => {
	keypair = await Secp256k1PrivateKeyExportable.createKeypair();
	multikey = await keypair.exportPublicKey('multikey');
	otherKeypair = await Secp256k1PrivateKeyExportable.createKeypair();
	otherMultikey = await otherKeypair.exportPublicKey('multikey');
});

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'], now: NOW * 1_000 });
});

afterEach(() => {
	vi.useRealTimers();
});

const encodePart = (data: unknown): string => toBase64Url(encodeUtf8(JSON.stringify(data)));

/** signs a token that's valid by default; set a claim or header to `undefined` to leave it out */
const signToken = async (
	claims: Record<string, unknown> = {},
	header: Record<string, unknown> = {},
	signer = keypair,
): Promise<string> => {
	const payload = { iss: ISSUER, aud: AUDIENCE, lxm: LXM, iat: NOW, exp: NOW + 60, jti: 'nonce', ...claims };
	const message = `${encodePart({ typ: 'JWT', alg: signer.jwtAlg, ...header })}.${encodePart(payload)}`;

	return `${message}.${toBase64Url(await signer.sign(encodeUtf8(message)))}`;
};

const setup = (options: Partial<ServiceJwtVerifierOptions> = {}) => {
	const resolve = vi.fn<DidDocumentResolver['resolve']>(async (did) => didDocument(did, multikey));
	const verifier = new ServiceJwtVerifier({ acceptAudiences: [AUDIENCE], resolver: { resolve }, ...options });

	return { resolve, verifier };
};

const requestWith = (authorization?: string): Request => {
	return new Request('http://example.com/xrpc/com.example.method', {
		headers: authorization !== undefined ? { authorization } : {},
	});
};

describe('verifyRequest()', () => {
	it.each(['Bearer', 'bearer', 'BEARER  '])('accepts tokens using the scheme %j', async (scheme) => {
		const { verifier } = setup();
		const request = requestWith(`${scheme} ${await signToken()}`);

		await expect(verifier.verifyRequest(request, { lxm: LXM })).resolves.toEqual({
			issuer: ISSUER,
			audience: AUDIENCE,
			lxm: LXM,
		});
	});

	it('challenges requests without an authorization header', async () => {
		const { verifier } = setup();

		await expect(verifier.verifyRequest(requestWith(), { lxm: LXM })).rejects.toThrow(AuthRequiredError);
	});

	it.each(['Basic abc', 'Bearer   '])('rejects the authorization header %j', async (authorization) => {
		const { verifier } = setup();

		await expectAuthError(verifier.verifyRequest(requestWith(authorization), { lxm: LXM }), 'MissingBearer');
	});

	it('stops when the request is aborted', async () => {
		const { verifier, resolve } = setup();
		const reason = new Error('client went away');
		const request = new Request('http://example.com/', {
			headers: { authorization: `Bearer ${await signToken()}` },
			signal: AbortSignal.abort(reason),
		});

		await expect(verifier.verifyRequest(request, { lxm: LXM })).rejects.toBe(reason);
		expect(resolve).not.toHaveBeenCalled();
	});
});

describe('checks made before resolving the issuer', () => {
	it.each([
		['is not a jwt', 'BadJwt', () => 'not-a-jwt'],
		['has no signature', 'BadJwt', async () => (await signToken()).split('.').slice(0, 2).join('.')],
		['has an issuer which is not a DID', 'BadJwt', () => signToken({ iss: 'issuer.example.com' })],
		['has a service as its issuer', 'BadJwt', () => signToken({ iss: `${ISSUER}#svc` })],
		['never expires', 'BadJwt', () => signToken({ exp: undefined })],
		['uses alg none', 'BadJwt', () => signToken({}, { alg: 'none' })],
		['uses an HMAC alg', 'BadJwt', () => signToken({}, { alg: 'HS256' })],
		['uses an RSA alg', 'BadJwt', () => signToken({}, { alg: 'RS256' })],
		['has an unsupported kid', 'BadJwtIssuer', () => signToken({}, { kid: '#other' })],
		['is missing lxm', 'BadJwt', () => signToken({ lxm: undefined })],
		['is for another method', 'BadJwtLexiconMethod', () => signToken({ lxm: 'com.example.other' })],
		['is for another audience', 'InvalidAudience', () => signToken({ aud: 'did:web:other.example.com' })],
		['is for a service of the audience', 'InvalidAudience', () => signToken({ aud: SERVICE_AUDIENCE })],
		['expires before it was issued', 'BadJwt', () => signToken({ exp: NOW - 1 })],
	])('rejects a token which %s', async (_name, code, create) => {
		const { verifier, resolve } = setup();

		await expectAuthError(verifier.verifyToken(await create(), { lxm: LXM }), code);
		expect(resolve).not.toHaveBeenCalled();
	});

	// anything outside the allowlist belongs to another token profile
	it.each(['at+jwt', 'AT+JWT', 'application/at+jwt', 'dpop+jwt', 'atproto-space-delegation+jwt', ''])(
		'rejects the typ %j',
		async (typ) => {
			const { verifier, resolve } = setup();

			await expectAuthError(verifier.verifyToken(await signToken({}, { typ }), { lxm: LXM }), 'BadJwtType');
			expect(resolve).not.toHaveBeenCalled();
		},
	);

	it.each([undefined, 'jwt', 'application/JWT'])('accepts the typ %j', async (typ) => {
		const { verifier } = setup();

		await expect(verifier.verifyToken(await signToken({}, { typ }), { lxm: LXM })).resolves.toBeTruthy();
	});

	it('accepts any of several methods', async () => {
		const { verifier } = setup();
		const token = await signToken();

		await expect(verifier.verifyToken(token, { lxm: ['com.example.other', LXM] })).resolves.toMatchObject({
			lxm: LXM,
		});
		await expectAuthError(
			verifier.verifyToken(token, { lxm: ['com.example.other', 'com.example.another'] }),
			'BadJwtLexiconMethod',
		);
		await expectAuthError(verifier.verifyToken(token, { lxm: [] }), 'BadJwtLexiconMethod');
	});

	it('enforces the expected issuer', async () => {
		const { verifier, resolve } = setup();
		const token = await signToken();

		await expectAuthError(
			verifier.verifyToken(token, { lxm: LXM, issuer: 'did:web:expected.example.com' }),
			'BadJwtIssuer',
		);
		expect(resolve).not.toHaveBeenCalled();

		await expect(verifier.verifyToken(token, { lxm: LXM, issuer: ISSUER })).resolves.toBeTruthy();
	});
});

describe('audiences', () => {
	const OTHER: AtprotoAudience = 'did:web:other.example.com#svc';

	it.each<{
		configured: (Did | AtprotoAudience)[] | null;
		accepts: string[];
		rejects: string[];
	}>([
		{ configured: [AUDIENCE, SERVICE_AUDIENCE], accepts: [AUDIENCE, SERVICE_AUDIENCE], rejects: [OTHER] },
		{ configured: [SERVICE_AUDIENCE], accepts: [SERVICE_AUDIENCE], rejects: [AUDIENCE, OTHER] },
		{ configured: null, accepts: [AUDIENCE, SERVICE_AUDIENCE, OTHER], rejects: [] },
		{ configured: [], accepts: [], rejects: [AUDIENCE, SERVICE_AUDIENCE, OTHER] },
	])('honors $configured, both configured and as an override', async ({ configured, accepts, rejects }) => {
		const { verifier } = setup({ acceptAudiences: configured });
		const { verifier: overridden } = setup({ acceptAudiences: ['did:web:unused.example.com'] });

		for (const aud of accepts) {
			const token = await signToken({ aud });
			const expected = { issuer: ISSUER, audience: aud, lxm: LXM };

			await expect(verifier.verifyToken(token, { lxm: LXM })).resolves.toEqual(expected);
			await expect(overridden.verifyToken(token, { lxm: LXM, acceptAudiences: configured })).resolves.toEqual(
				expected,
			);
		}

		for (const aud of rejects) {
			const token = await signToken({ aud });

			await expectAuthError(verifier.verifyToken(token, { lxm: LXM }), 'InvalidAudience');
			await expectAuthError(
				overridden.verifyToken(token, { lxm: LXM, acceptAudiences: configured }),
				'InvalidAudience',
			);
		}
	});
});

describe('lifetime', () => {
	const options = { maxAge: 60, clockLeeway: 5 };

	it.each([
		['iat just within the leeway', { iat: NOW + 5 }],
		['nbf just within the leeway', { nbf: NOW + 5 }],
		['exp just within the leeway', { iat: NOW - 60, exp: NOW - 5 }],
		['the longest exp allowed', { exp: NOW + 65 }],
		['the oldest iat allowed', { iat: NOW - 65 }],
		['no iat', { iat: undefined }],
	])('accepts %s', async (_name, claims) => {
		const { verifier } = setup(options);

		await expect(verifier.verifyToken(await signToken(claims), { lxm: LXM })).resolves.toBeTruthy();
	});

	it.each([
		['iat past the leeway', 'JwtNotYetValid', { iat: NOW + 6 }],
		['nbf past the leeway', 'JwtNotYetValid', { nbf: NOW + 6 }],
		['exp past the leeway', 'JwtExpired', { iat: NOW - 60, exp: NOW - 6 }],
		['exp too far ahead', 'JwtTooOld', { exp: NOW + 66 }],
		['iat too far behind', 'JwtTooOld', { iat: NOW - 66 }],
	])('rejects %s', async (_name, code, claims) => {
		const { verifier } = setup(options);

		await expectAuthError(verifier.verifyToken(await signToken(claims), { lxm: LXM }), code);
	});
});

/** replaces the signature of a token */
const resignToken = (
	token: string,
	resign: (signature: Uint8Array, message: Uint8Array) => Uint8Array,
): string => {
	const end = token.lastIndexOf('.');
	const signature = resign(fromBase64Url(token.slice(end + 1)), encodeUtf8(token.slice(0, end)));

	return `${token.slice(0, end)}.${toBase64Url(signature)}`;
};

describe.each([
	{
		curve: 'secp256k1',
		createKeypair: () => Secp256k1PrivateKeyExportable.createKeypair(),
		order: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
		otherAlg: 'ES256',
	},
	{
		curve: 'p256',
		createKeypair: () => P256PrivateKeyExportable.createKeypair(),
		order: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
		otherAlg: 'ES256K',
	},
])('$curve signatures', ({ createKeypair, order, otherAlg }) => {
	const setupIssuer = async () => {
		const signer: PrivateKeyExportable = await createKeypair();
		const issuerKey = await signer.exportPublicKey('multikey');

		const { verifier, resolve } = setup();
		resolve.mockImplementation(async (did) => didDocument(did, issuerKey));

		return { signer, verifier };
	};

	it('accepts a token signed by the issuer', async () => {
		const { signer, verifier } = await setupIssuer();
		const token = await signToken({}, { kid: '#atproto' }, signer);

		await expect(verifier.verifyToken(token, { lxm: LXM })).resolves.toBeTruthy();
	});

	// not every JOSE library normalizes its signatures
	it('accepts a high-S signature', async () => {
		const { signer, verifier } = await setupIssuer();
		const token = resignToken(await signToken({}, {}, signer), (signature) => {
			const s = order - BigInt(`0x${toBase16(signature.subarray(32))}`);
			return concat([signature.subarray(0, 32), fromBase16(s.toString(16).padStart(64, '0'))]);
		});

		await expect(verifier.verifyToken(token, { lxm: LXM })).resolves.toBeTruthy();
	});

	// JWS signatures are always in the compact format (RFC 7518 §3.4)
	it('rejects a DER signature', async () => {
		const { signer, verifier } = await setupIssuer();
		const key = createPrivateKey({ key: await signer.exportPrivateKey('jwk'), format: 'jwk' });
		const token = resignToken(await signToken({}, {}, signer), (_signature, message) => {
			return sign('sha256', message, key);
		});

		await expectAuthError(verifier.verifyToken(token, { lxm: LXM }), 'BadJwtSignature');
	});

	it("rejects an alg which is not for the issuer's key", async () => {
		const { signer, verifier } = await setupIssuer();
		const token = await signToken({}, { alg: otherAlg }, signer);

		await expectAuthError(verifier.verifyToken(token, { lxm: LXM }), 'BadJwtIssuer');
	});
});

describe('signature', () => {
	it('rejects a token signed with another key', async () => {
		const { verifier, resolve } = setup();
		const token = await signToken({}, {}, otherKeypair);

		await expectAuthError(verifier.verifyToken(token, { lxm: LXM }), 'BadJwtSignature');

		// the second lookup checks whether the key was rotated
		expect(resolve.mock.calls.map(([, opts]) => opts?.noCache)).toEqual([false, true]);
	});

	it('rejects a token whose claims were changed after signing', async () => {
		const { verifier } = setup();
		const [header, , signature] = (await signToken()).split('.');
		const [, payload] = (await signToken({ jti: 'changed' })).split('.');

		await expectAuthError(
			verifier.verifyToken(`${header}.${payload}.${signature}`, { lxm: LXM }),
			'BadJwtSignature',
		);
	});

	it.each([
		['is outdated', () => didDocument(ISSUER, otherMultikey)],
		['has no signing key', () => didDocument(ISSUER)],
	])('looks up the issuer again when the cached document %s', async (_name, cached) => {
		const { verifier, resolve } = setup();
		resolve.mockImplementation(async (did, opts) => (opts?.noCache ? didDocument(did, multikey) : cached()));

		await expect(verifier.verifyToken(await signToken(), { lxm: LXM })).resolves.toBeTruthy();
		expect(resolve).toHaveBeenCalledTimes(2);

		// the signature still has to match the key found by looking again
		await expectAuthError(
			verifier.verifyToken(await signToken({}, {}, await Secp256k1PrivateKeyExportable.createKeypair()), {
				lxm: LXM,
			}),
			'BadJwtSignature',
		);
	});

	it.each([
		['no signing key', () => didDocument(ISSUER)],
		['an unreadable signing key', () => didDocument(ISSUER, 'zinvalid')],
	])('rejects an issuer with %s', async (_name, document) => {
		const { verifier, resolve } = setup();
		resolve.mockImplementation(async () => document());

		await expectAuthError(verifier.verifyToken(await signToken(), { lxm: LXM }), 'BadJwtIssuer');
	});
});

describe('issuer resolution', () => {
	it('reports a failing resolver', async () => {
		const { verifier, resolve } = setup();
		resolve.mockRejectedValue(new Error('network down'));

		await expectAuthError(verifier.verifyToken(await signToken(), { lxm: LXM }), 'DidResolutionFailed');
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it('gives up on a resolver which takes too long', async () => {
		const timeout = new AbortController();
		using spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);

		const { verifier, resolve } = setup({ didResolveTimeout: 1_234 });
		resolve.mockImplementation((_did, opts) => {
			return new Promise((_resolve, reject) => {
				opts!.signal!.addEventListener('abort', () => reject(opts!.signal!.reason));
				timeout.abort(new DOMException('timed out', 'TimeoutError'));
			});
		});

		await expectAuthError(verifier.verifyToken(await signToken(), { lxm: LXM }), 'DidResolutionFailed');
		expect(spy).toHaveBeenCalledWith(1_234);
	});

	it('rethrows the reason when the caller aborts', async () => {
		const controller = new AbortController();
		const reason = new Error('cancelled');

		const { verifier, resolve } = setup();
		resolve.mockImplementation(async (_did, opts) => {
			controller.abort(reason);
			throw opts!.signal!.reason;
		});

		await expect(
			verifier.verifyToken(await signToken(), { lxm: LXM, signal: controller.signal }),
		).rejects.toBe(reason);
	});
});

const createStore = () => {
	const seen = new Set<string>();

	return vi.fn<ReplayStore['check']>(async ({ iss, jti }) => {
		const key = `${iss}:${jti}`;
		const unique = !seen.has(key);
		seen.add(key);

		return unique;
	});
};

describe('replay protection', () => {
	it('rejects a token used before, retaining it until it can no longer be accepted', async () => {
		const check = createStore();
		const { verifier } = setup({ replayStore: { check }, clockLeeway: 5 });
		const token = await signToken();

		await expect(verifier.verifyToken(token, { lxm: LXM })).resolves.toBeTruthy();
		await expectAuthError(verifier.verifyToken(token, { lxm: LXM }), 'NonceNotUnique');

		expect(check).toHaveBeenCalledWith({ iss: ISSUER, jti: 'nonce' }, 65);
	});

	it('requires jti', async () => {
		const { verifier } = setup({ replayStore: { check: createStore() } });

		await expectAuthError(verifier.verifyToken(await signToken({ jti: undefined }), { lxm: LXM }), 'BadJwt');
	});

	it('never records tokens with a bad signature', async () => {
		const check = createStore();
		const { verifier } = setup({ replayStore: { check } });
		const forged = await signToken({}, {}, otherKeypair);

		await expectAuthError(verifier.verifyToken(forged, { lxm: LXM }), 'BadJwtSignature');
		expect(check).not.toHaveBeenCalled();
	});
});
