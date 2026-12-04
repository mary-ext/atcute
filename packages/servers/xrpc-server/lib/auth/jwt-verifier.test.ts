import { type PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { Did, Nsid } from '@atcute/lexicons';
import type { AtprotoAudience } from '@atcute/lexicons/syntax';
import { fromBase64Url, toBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

import { assert, beforeAll, describe, expect, it, vi } from 'vitest';

import { AuthRequiredError } from '../main/xrpc-error.ts';

import { createServiceJwt } from './jwt-creator.ts';
import { type ReplayStore, ServiceJwtVerifier } from './jwt-verifier.ts';

const encodeJwtPart = (data: unknown): string => toBase64Url(encodeUtf8(JSON.stringify(data)));

// re-sign a header/payload pair with the given keypair, producing a valid-signature JWT. used
// to construct tokens that exercise code paths `createServiceJwt` wouldn't (e.g. custom `kid`,
// missing `lxm`, synthetic `nbf`, stale `iat`).
const signRaw = async (keypair: PrivateKeyExportable, header: unknown, payload: unknown): Promise<string> => {
	const headerB64 = encodeJwtPart(header);
	const payloadB64 = encodeJwtPart(payload);
	const signature = await keypair.sign(encodeUtf8(`${headerB64}.${payloadB64}`));

	return `${headerB64}.${payloadB64}.${toBase64Url(signature)}`;
};

const makeResolver = (kp: PrivateKeyExportable) => {
	const resolve = async (did: Did) => {
		return {
			'@context': [],
			id: did,
			verificationMethod: [
				{
					id: `${did}#atproto`,
					type: 'Multikey',
					controller: did,
					publicKeyMultibase: await kp.exportPublicKey('multikey'),
				},
			],
		};
	};

	return { resolve };
};

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- caller-asserted shape
const decodePortion = <T>(part: string): T => {
	return JSON.parse(decodeUtf8From(fromBase64Url(part)));
};

const bearer = (jwt: string): Request => {
	return new Request('http://example.com/xrpc/com.example.method', {
		headers: { authorization: `Bearer ${jwt}` },
	});
};

const expectAuthError = async (promise: Promise<unknown>, code: string): Promise<AuthRequiredError> => {
	let caught: unknown;
	try {
		await promise;
	} catch (e) {
		caught = e;
	}

	assert(caught instanceof AuthRequiredError);
	assert(caught.headers instanceof Headers);

	expect(caught.headers.get('www-authenticate')).toContain(`error="${code}"`);
	return caught;
};

describe('ServiceJwtVerifier', () => {
	const issuerDid: Did = 'did:web:issuer.example.com';
	const audienceDid = 'did:web:audience.example.com' satisfies Did;
	const audienceRef: AtprotoAudience = `${audienceDid}#svc`;
	const lxm: Nsid = 'com.example.method';

	let keypair: PrivateKeyExportable;

	beforeAll(async () => {
		keypair = await Secp256k1PrivateKeyExportable.createKeypair();
	});

	it('verifies a valid JWT with bare DID audience', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: audienceDid,
			lxm,
		});

		const result = await verifier.verifyRequest(bearer(jwt), { lxm });
		expect(result).toEqual({ audience: audienceDid, issuer: issuerDid, lxm });
	});

	it('verifies a JWT with DID+fragment audience', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceRef],
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceRef, lxm });

		const result = await verifier.verifyRequest(bearer(jwt), { lxm });
		expect(result.audience).toBe(audienceRef);
	});

	it('accepts either form when multiple audiences are configured', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceRef, audienceDid],
			resolver: makeResolver(keypair),
		});

		for (const aud of [audienceDid, audienceRef] as const) {
			const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: aud, lxm });
			await expect(verifier.verifyRequest(bearer(jwt), { lxm })).resolves.toBeTruthy();
		}
	});

	it('rejects a JWT whose audience is not in the configured list', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceRef],
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });

		await expectAuthError(verifier.verifyRequest(bearer(jwt), { lxm }), 'InvalidAudience');
	});

	it('skips audience validation when acceptAudiences is null', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: null,
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: 'did:web:unrelated.example',
			lxm,
		});

		await expect(verifier.verifyRequest(bearer(jwt), { lxm })).resolves.toBeTruthy();
	});

	it('rejects every audience when acceptAudiences is an empty array', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [],
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });

		await expectAuthError(verifier.verifyRequest(bearer(jwt), { lxm }), 'InvalidAudience');
	});

	it('rejects a JWT with an unsupported `kid` header', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const [headerB64, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');

		const header = { ...decodePortion<Record<string, unknown>>(headerB64!), kid: '#someOtherKey' };
		const payload = decodePortion<Record<string, unknown>>(payloadB64!);
		const tampered = await signRaw(keypair, header, payload);

		await expectAuthError(verifier.verifyRequest(bearer(tampered), { lxm }), 'BadJwtIssuer');
	});

	it('accepts a JWT with `kid: "#atproto"`', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const [headerB64, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');

		const header = { ...decodePortion<Record<string, unknown>>(headerB64!), kid: '#atproto' };
		const payload = decodePortion<Record<string, unknown>>(payloadB64!);
		const signed = await signRaw(keypair, header, payload);

		await expect(verifier.verifyRequest(bearer(signed), { lxm })).resolves.toBeTruthy();
	});

	it('rejects a JWT missing the `lxm` claim', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const [headerB64, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');

		const header = decodePortion<Record<string, unknown>>(headerB64!);
		const { lxm: _, ...payload } = decodePortion<Record<string, unknown>>(payloadB64!);
		const signed = await signRaw(keypair, header, payload);

		await expectAuthError(verifier.verifyRequest(bearer(signed), { lxm }), 'BadJwt');
	});

	it('rejects when the Authorization header is missing', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const request = new Request('http://example.com/xrpc/com.example.method');
		await expect(verifier.verifyRequest(request, { lxm })).rejects.toBeInstanceOf(AuthRequiredError);
	});

	it('rejects when the Authorization header does not use Bearer', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const request = new Request('http://example.com/xrpc/com.example.method', {
			headers: { authorization: 'Basic abc' },
		});

		await expectAuthError(verifier.verifyRequest(request, { lxm }), 'MissingBearer');
	});

	it('rejects an expired JWT', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const now = Math.floor(Date.now() / 1_000);
		const jwt = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: audienceDid,
			lxm,
			issuedAt: now - 120,
			expiresIn: 60,
		});

		await expectAuthError(verifier.verifyRequest(bearer(jwt), { lxm }), 'JwtExpired');
	});

	it('rejects a JWT whose `nbf` is in the future', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const now = Math.floor(Date.now() / 1_000);
		const [headerB64, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');

		const header = decodePortion<Record<string, unknown>>(headerB64!);
		const payload = { ...decodePortion<Record<string, unknown>>(payloadB64!), nbf: now + 120 };
		const signed = await signRaw(keypair, header, payload);

		await expectAuthError(verifier.verifyRequest(bearer(signed), { lxm }), 'JwtNotYetValid');
	});

	it('rejects a JWT exceeding the configured maxAge', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
			maxAge: 60,
		});

		const now = Math.floor(Date.now() / 1_000);
		const jwt = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: audienceDid,
			lxm,
			issuedAt: now,
			expiresIn: 3600,
		});

		await expectAuthError(verifier.verifyRequest(bearer(jwt), { lxm }), 'JwtTooOld');
	});

	it('consults the replay store and rejects duplicates', async () => {
		const seen = new Set<string>();
		const replayStore: ReplayStore = {
			async check({ iss, jti }) {
				const key = `${iss}:${jti}`;
				if (seen.has(key)) {
					return false;
				}
				seen.add(key);
				return true;
			},
		};

		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
			replayStore,
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });

		await expect(verifier.verifyRequest(bearer(jwt), { lxm })).resolves.toBeTruthy();
		await expectAuthError(verifier.verifyRequest(bearer(jwt), { lxm }), 'NonceNotUnique');
	});

	it('rejects a JWT without jti when a replay store is configured', async () => {
		const replayStore: ReplayStore = {
			async check() {
				return true;
			},
		};

		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
			replayStore,
		});

		const [headerB64, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');

		const header = decodePortion<Record<string, unknown>>(headerB64!);
		const { jti: _, ...payload } = decodePortion<Record<string, unknown>>(payloadB64!);
		const signed = await signRaw(keypair, header, payload);

		await expectAuthError(verifier.verifyRequest(bearer(signed), { lxm }), 'BadJwt');
	});

	it('passes a replay TTL covering exp + clockLeeway', async () => {
		const check = vi.fn<ReplayStore['check']>(async () => true);
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
			clockLeeway: 5,
			replayStore: { check },
		});

		const now = Math.floor(Date.now() / 1_000);
		const jwt = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: audienceDid,
			lxm,
			issuedAt: now,
			expiresIn: 60,
		});

		await verifier.verifyToken(jwt, { lxm });

		expect(check).toHaveBeenCalledTimes(1);
		const [, ttlSeconds] = check.mock.calls[0]!;
		expect(ttlSeconds).toBeGreaterThanOrEqual(64);
		expect(ttlSeconds).toBeLessThanOrEqual(66);
	});

	it('verifies a raw JWT string via verifyToken()', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });
		const result = await verifier.verifyToken(jwt, { lxm });
		expect(result).toEqual({ audience: audienceDid, issuer: issuerDid, lxm });

		await expectAuthError(verifier.verifyToken('not-a-jwt', { lxm }), 'BadJwt');
	});

	it('matches the Bearer scheme case-insensitively and rejects empty tokens', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });

		for (const header of [`bearer ${jwt}`, `BEARER   ${jwt}  `]) {
			const req = new Request('http://example.com/xrpc/com.example.method', {
				headers: { authorization: header },
			});
			await expect(verifier.verifyRequest(req, { lxm })).resolves.toMatchObject({ issuer: issuerDid });
		}

		const emptyReq = new Request('http://example.com/xrpc/com.example.method', {
			headers: { authorization: 'Bearer   ' },
		});
		await expectAuthError(verifier.verifyRequest(emptyReq, { lxm }), 'MissingBearer');
	});

	it('allowlists JWT typ values and rejects other token profiles before DID resolution', async () => {
		const resolve = vi.fn(makeResolver(keypair).resolve);
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: { resolve },
		});

		const [, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');
		const payload = decodePortion<Record<string, unknown>>(payloadB64!);

		for (const typ of [undefined, 'JWT', 'jwt', 'application/jwt', 'application/JWT']) {
			const header = typ === undefined ? { alg: keypair.jwtAlg } : { alg: keypair.jwtAlg, typ };
			const signed = await signRaw(keypair, header, payload);
			await expect(verifier.verifyToken(signed, { lxm })).resolves.toMatchObject({ issuer: issuerDid });
		}

		resolve.mockClear();

		for (const typ of [
			'at+jwt',
			'AT+JWT',
			'application/at+jwt',
			'refresh+jwt',
			'dpop+jwt',
			'atproto-space-delegation+jwt',
			'',
		]) {
			const signed = await signRaw(keypair, { alg: keypair.jwtAlg, typ }, payload);
			await expectAuthError(verifier.verifyToken(signed, { lxm }), 'BadJwtType');
		}

		expect(resolve).not.toHaveBeenCalled();
	});

	it('rejects unsupported alg values before DID resolution', async () => {
		const resolve = vi.fn(makeResolver(keypair).resolve);
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: { resolve },
		});

		const [, payloadB64] = (
			await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm })
		).split('.');
		const payload = decodePortion<Record<string, unknown>>(payloadB64!);

		for (const alg of ['none', 'HS256', 'RS256']) {
			const signed = await signRaw(keypair, { alg, typ: 'JWT' }, payload);
			await expectAuthError(verifier.verifyToken(signed, { lxm }), 'BadJwt');
		}

		expect(resolve).not.toHaveBeenCalled();
	});

	it('applies clockLeeway to maxAge and rejects future iat beyond clockLeeway', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: makeResolver(keypair),
			maxAge: 60,
			clockLeeway: 5,
		});

		const now = Math.floor(Date.now() / 1_000);

		const skewedValid = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: audienceDid,
			lxm,
			issuedAt: now + 3,
			expiresIn: 60,
		});
		await expect(verifier.verifyToken(skewedValid, { lxm })).resolves.toMatchObject({ issuer: issuerDid });

		const futureIat = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: audienceDid,
			lxm,
			issuedAt: now + 20,
			expiresIn: 30,
		});
		await expectAuthError(verifier.verifyToken(futureIat, { lxm }), 'JwtNotYetValid');
	});

	it('supports per-call acceptAudiences overrides', async () => {
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid, audienceRef],
			resolver: makeResolver(keypair),
		});

		const bareJwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });
		const refJwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceRef, lxm });
		const otherJwt = await createServiceJwt({
			keypair,
			issuer: issuerDid,
			audience: 'did:web:other.example.com#svc',
			lxm,
		});

		await expectAuthError(
			verifier.verifyToken(bareJwt, { lxm, acceptAudiences: [audienceRef] }),
			'InvalidAudience',
		);
		await expect(verifier.verifyToken(refJwt, { lxm, acceptAudiences: [audienceRef] })).resolves.toBeTruthy();
		await expect(verifier.verifyToken(otherJwt, { lxm, acceptAudiences: null })).resolves.toBeTruthy();
		await expectAuthError(verifier.verifyToken(refJwt, { lxm, acceptAudiences: [] }), 'InvalidAudience');
	});

	it('enforces per-call issuer before DID resolution', async () => {
		const resolve = vi.fn(makeResolver(keypair).resolve);
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: { resolve },
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });

		await expectAuthError(
			verifier.verifyToken(jwt, { lxm, issuer: 'did:web:expected.example.com' }),
			'BadJwtIssuer',
		);
		expect(resolve).not.toHaveBeenCalled();

		await expect(verifier.verifyToken(jwt, { lxm, issuer: issuerDid })).resolves.toMatchObject({
			issuer: issuerDid,
		});
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it('retries uncached when the cached DID document is missing #atproto', async () => {
		const multikey = await keypair.exportPublicKey('multikey');
		const resolve = vi.fn(async (did: Did, opts?: { noCache?: boolean }) => {
			if (!opts?.noCache) {
				return { '@context': [], id: did, verificationMethod: [] };
			}
			return {
				'@context': [],
				id: did,
				verificationMethod: [
					{
						id: `${did}#atproto`,
						type: 'Multikey',
						controller: did,
						publicKeyMultibase: multikey,
					},
				],
			};
		});

		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: { resolve },
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });
		await expect(verifier.verifyToken(jwt, { lxm })).resolves.toMatchObject({ issuer: issuerDid });
		expect(resolve).toHaveBeenCalledTimes(2);
		expect(resolve.mock.calls[0]![1]?.noCache).toBe(false);
		expect(resolve.mock.calls[1]![1]?.noCache).toBe(true);
	});

	it('propagates caller AbortSignal instead of returning DidResolutionFailed', async () => {
		const controller = new AbortController();
		const verifier = new ServiceJwtVerifier({
			acceptAudiences: [audienceDid],
			resolver: {
				async resolve(_did, opts) {
					controller.abort(new DOMException('cancelled', 'AbortError'));
					opts?.signal?.throwIfAborted();
					throw new Error('unreachable');
				},
			},
		});

		const jwt = await createServiceJwt({ keypair, issuer: issuerDid, audience: audienceDid, lxm });
		await expect(verifier.verifyToken(jwt, { lxm, signal: controller.signal })).rejects.toMatchObject({
			name: 'AbortError',
		});
	});
});
