import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable, parseDidKey } from '@atcute/crypto';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { toBase64Url } from '@atcute/multibase';
import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it, vi } from 'vitest';

import { verifySpaceCredential } from './credential.ts';
import { SpaceCredentialError } from './errors.ts';
import { createCredentialPopHeaders, formatSpaceCredentialAuth } from './mac.ts';
import { SPACE_CREDENTIAL_TYP, createSpaceCredential, parseSpaceToken } from './token.ts';

const AUTHORITY: Did = 'did:example:authority';
const OTHER_AUTHORITY: Did = 'did:example:other';
const SERVICE: Did = 'did:web:api.example.com';
const OTHER_SERVICE: Did = 'did:web:other.example.com';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;
const OTHER_SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/random`;

const b64Json = (obj: Record<string, unknown>): string => {
	return toBase64Url(encodeUtf8(JSON.stringify(obj)));
};

const signCustomCredential = async (
	keypair: Secp256k1PrivateKeyExportable | P256PrivateKeyExportable,
	payload: Record<string, unknown>,
	headerOverrides: Record<string, unknown> = {},
): Promise<string> => {
	const header = { alg: keypair.jwtAlg, typ: SPACE_CREDENTIAL_TYP, kid: '#atproto', ...headerOverrides };
	const input = `${b64Json(header)}.${b64Json(payload)}`;
	const sig = await keypair.sign(encodeUtf8(input));
	return `${input}.${toBase64Url(sig)}`;
};

const setupValidRequest = async (opts?: {
	audience?: Did;
	space?: SpaceRef;
	authorityKey?: Secp256k1PrivateKeyExportable | P256PrivateKeyExportable;
	holderKey?: P256PrivateKeyExportable;
	scheme?: string;
}) => {
	const authorityKey = opts?.authorityKey ?? (await Secp256k1PrivateKeyExportable.createKeypair());
	const holderKey = opts?.holderKey ?? (await P256PrivateKeyExportable.createKeypair());
	const authorityDidKey = await authorityKey.exportPublicKey('did');
	const holderDidKey = await holderKey.exportPublicKey('did');
	const space = opts?.space ?? SPACE;
	const audience = opts?.audience ?? SERVICE;

	const jwt = await createSpaceCredential({
		iss: AUTHORITY,
		sub: space,
		keyId: holderDidKey,
		keypair: authorityKey,
	});
	const authorization = opts?.scheme ? `${opts.scheme} ${jwt}` : formatSpaceCredentialAuth(jwt);
	const { headers } = await createCredentialPopHeaders({
		authorization,
		audience,
		keypair: holderKey,
	});

	return { authorityKey, authorityDidKey, holderKey, holderDidKey, jwt, headers };
};

describe('verifySpaceCredential', () => {
	it('verifies a valid request with plain object headers and Fetch Headers', async () => {
		const { authorityDidKey, holderDidKey, jwt, headers } = await setupValidRequest();
		const { payload } = parseSpaceToken('credential', jwt);

		const fromRecord = await verifySpaceCredential(headers, {
			audience: SERVICE,
			space: SPACE,
			getSigningKey: () => authorityDidKey,
		});
		expect(fromRecord).toEqual({
			space: SPACE,
			authority: AUTHORITY,
			audience: SERVICE,
			jti: payload.jti,
			keyId: holderDidKey,
			issuedAt: payload.iat * 1000,
			expiresAt: payload.exp * 1000,
		});

		const fromFetchHeaders = await verifySpaceCredential(new Headers(headers), {
			audience: SERVICE,
			space: SPACE,
			getSigningKey: () => parseDidKey(authorityDidKey),
		});
		expect(fromFetchHeaders).toEqual(fromRecord);
	});

	it('accepts the Atproto-Space-Credential scheme in any case when signed over the exact received header', async () => {
		const { authorityDidKey, headers } = await setupValidRequest({
			scheme: 'atproto-space-credential',
		});

		const result = await verifySpaceCredential(headers, {
			audience: SERVICE,
			space: SPACE,
			getSigningKey: () => authorityDidKey,
		});
		expect(result.space).toBe(SPACE);
		expect(result.authority).toBe(AUTHORITY);
	});

	it('supports audience: null and omitting space for generic middleware', async () => {
		const { authorityDidKey, headers } = await setupValidRequest({ audience: OTHER_SERVICE });

		const result = await verifySpaceCredential(headers, {
			audience: null,
			getSigningKey: () => authorityDidKey,
		});
		expect(result.audience).toBe(OTHER_SERVICE);
		expect(result.space).toBe(SPACE);
	});

	it('retries once with forceRefresh on authority signing key rotation (including across curves)', async () => {
		const oldKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const rotatedKey = await P256PrivateKeyExportable.createKeypair();
		const oldFound = parseDidKey(await oldKey.exportPublicKey('did'));
		const rotatedFound = parseDidKey(await rotatedKey.exportPublicKey('did'));

		const { headers } = await setupValidRequest({ authorityKey: rotatedKey });
		const getSigningKey = vi.fn((_iss: Did, forceRefresh: boolean) =>
			forceRefresh ? rotatedFound : oldFound,
		);

		const result = await verifySpaceCredential(headers, {
			audience: SERVICE,
			space: SPACE,
			getSigningKey,
		});
		expect(result.authority).toBe(AUTHORITY);
		expect(getSigningKey).toHaveBeenCalledTimes(2);
		expect(getSigningKey).toHaveBeenNthCalledWith(1, AUTHORITY, false);
		expect(getSigningKey).toHaveBeenNthCalledWith(2, AUTHORITY, true);
	});

	it('rejects missing, non-space, or repeated Authorization headers with MissingJwt without calling getSigningKey', async () => {
		const { jwt, headers } = await setupValidRequest();
		const getSigningKey = vi.fn();

		for (const badHeaders of [
			{},
			{ ...headers, authorization: `Bearer ${jwt}` },
			{ ...headers, authorization: [headers.authorization!, headers.authorization!] },
		]) {
			await expect(
				verifySpaceCredential(badHeaders, { audience: SERVICE, getSigningKey }),
			).rejects.toMatchObject({
				name: 'SpaceCredentialError',
				code: 'MissingJwt',
			});
		}

		expect(getSigningKey).not.toHaveBeenCalled();
	});

	it('rejects malformed, future, and expired JWTs locally without calling getSigningKey', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const holderKey = await P256PrivateKeyExportable.createKeypair();
		const holderDidKey = await holderKey.exportPublicKey('did');
		const now = Math.floor(Date.now() / 1000);
		const getSigningKey = vi.fn();

		// malformed JWT
		{
			const { headers } = await createCredentialPopHeaders({
				authorization: formatSpaceCredentialAuth('not-a-jwt'),
				audience: SERVICE,
				keypair: holderKey,
			});
			await expect(
				verifySpaceCredential(headers, { audience: SERVICE, getSigningKey }),
			).rejects.toMatchObject({ code: 'BadJwt' });
		}

		// expired credential
		{
			const expired = await signCustomCredential(authorityKey, {
				iss: AUTHORITY,
				sub: SPACE,
				cnf: { kid: holderDidKey },
				iat: now - 700,
				exp: now - 100,
				jti: 'expired-1',
			});
			const { headers } = await createCredentialPopHeaders({
				authorization: formatSpaceCredentialAuth(expired),
				audience: SERVICE,
				keypair: holderKey,
			});
			await expect(
				verifySpaceCredential(headers, { audience: SERVICE, getSigningKey }),
			).rejects.toMatchObject({ code: 'JwtExpired' });
		}

		// future iat
		{
			const future = await signCustomCredential(authorityKey, {
				iss: AUTHORITY,
				sub: SPACE,
				cnf: { kid: holderDidKey },
				iat: now + 60,
				exp: now + 660,
				jti: 'future-1',
			});
			const { headers } = await createCredentialPopHeaders({
				authorization: formatSpaceCredentialAuth(future),
				audience: SERVICE,
				keypair: holderKey,
			});
			await expect(
				verifySpaceCredential(headers, { audience: SERVICE, getSigningKey }),
			).rejects.toMatchObject({ code: 'BadJwt' });
		}

		expect(getSigningKey).not.toHaveBeenCalled();
	});

	it('rejects non-space sub and issuer/authority mismatch without calling getSigningKey', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const otherKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const holderKey = await P256PrivateKeyExportable.createKeypair();
		const holderDidKey = await holderKey.exportPublicKey('did');
		const now = Math.floor(Date.now() / 1000);
		const getSigningKey = vi.fn();

		// non-SpaceRef sub
		{
			const badSub = await signCustomCredential(authorityKey, {
				iss: AUTHORITY,
				sub: 'not-a-space-ref',
				cnf: { kid: holderDidKey },
				iat: now,
				exp: now + 600,
				jti: 'bad-sub',
			});
			const { headers } = await createCredentialPopHeaders({
				authorization: formatSpaceCredentialAuth(badSub),
				audience: SERVICE,
				keypair: holderKey,
			});
			await expect(
				verifySpaceCredential(headers, { audience: SERVICE, getSigningKey }),
			).rejects.toMatchObject({ code: 'BadJwtSub' });
		}

		// issuer is not the space's authority
		{
			const wrongIss = await createSpaceCredential({
				iss: OTHER_AUTHORITY,
				sub: SPACE,
				keyId: holderDidKey,
				keypair: otherKey,
			});
			const { headers } = await createCredentialPopHeaders({
				authorization: formatSpaceCredentialAuth(wrongIss),
				audience: SERVICE,
				keypair: holderKey,
			});
			await expect(
				verifySpaceCredential(headers, { audience: SERVICE, getSigningKey }),
			).rejects.toMatchObject({ code: 'BadJwtIss' });
		}

		expect(getSigningKey).not.toHaveBeenCalled();
	});

	it('rejects missing, invalid, or repeated Atproto-Space-Audience and bad PoP signatures without calling getSigningKey', async () => {
		const { jwt, headers } = await setupValidRequest();
		const getSigningKey = vi.fn();

		// repeated audience in Node-style record
		await expect(
			verifySpaceCredential(
				{ ...headers, 'atproto-space-audience': [SERVICE, SERVICE] },
				{ audience: SERVICE, getSigningKey },
			),
		).rejects.toMatchObject({ code: 'BadSpaceSignature' });

		// repeated audience joined by Fetch Headers
		const repeatedFetch = new Headers(headers);
		repeatedFetch.append('atproto-space-audience', SERVICE);
		await expect(
			verifySpaceCredential(repeatedFetch, { audience: SERVICE, getSigningKey }),
		).rejects.toMatchObject({ code: 'BadSpaceSignature' });

		// invalid audience DID
		await expect(
			verifySpaceCredential(
				{ ...headers, 'atproto-space-audience': 'not-a-did' },
				{ audience: SERVICE, getSigningKey },
			),
		).rejects.toMatchObject({ code: 'BadSpaceSignature' });

		// unsigned request
		const { signature: _, 'signature-input': __, ...unsigned } = headers;
		await expect(verifySpaceCredential(unsigned, { audience: SERVICE, getSigningKey })).rejects.toMatchObject(
			{ code: 'BadSpaceSignature' },
		);

		// signed by wrong P-256 key
		const wrongHolder = await P256PrivateKeyExportable.createKeypair();
		const { headers: wrongKeyHeaders } = await createCredentialPopHeaders({
			authorization: formatSpaceCredentialAuth(jwt),
			audience: SERVICE,
			keypair: wrongHolder,
		});
		await expect(
			verifySpaceCredential(wrongKeyHeaders, { audience: SERVICE, getSigningKey }),
		).rejects.toMatchObject({ code: 'BadSpaceSignature' });

		// non-P-256 cnf.kid
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const secpHolder = await Secp256k1PrivateKeyExportable.createKeypair();
		const badCnfJwt = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: await secpHolder.exportPublicKey('did'),
			keypair: authorityKey,
		});
		await expect(
			verifySpaceCredential(
				{
					...headers,
					authorization: formatSpaceCredentialAuth(badCnfJwt),
				},
				{ audience: SERVICE, getSigningKey },
			),
		).rejects.toMatchObject({ code: 'BadSpaceSignature' });

		expect(getSigningKey).not.toHaveBeenCalled();
	});

	it('rejects audience mismatch with BadSpaceAudience and space mismatch with InvalidCredential before calling getSigningKey', async () => {
		const { headers } = await setupValidRequest({ audience: OTHER_SERVICE, space: SPACE });
		const getSigningKey = vi.fn();

		await expect(
			verifySpaceCredential(headers, { audience: SERVICE, space: SPACE, getSigningKey }),
		).rejects.toMatchObject({ code: 'BadSpaceAudience' });

		await expect(
			verifySpaceCredential(headers, { audience: OTHER_SERVICE, space: OTHER_SPACE, getSigningKey }),
		).rejects.toMatchObject({ code: 'InvalidCredential' });

		expect(getSigningKey).not.toHaveBeenCalled();
	});

	it('rejects forged authority JWT signatures with BadJwtSignature', async () => {
		const realAuthorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const forgerKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const realAuthorityDidKey = await realAuthorityKey.exportPublicKey('did');

		const { headers } = await setupValidRequest({ authorityKey: forgerKey });

		await expect(
			verifySpaceCredential(headers, {
				audience: SERVICE,
				space: SPACE,
				getSigningKey: () => realAuthorityDidKey,
			}),
		).rejects.toMatchObject({ code: 'BadJwtSignature' });
	});

	it('propagates non-token errors thrown by getSigningKey and validates options', async () => {
		const { headers } = await setupValidRequest();
		const boom = new Error('network down');

		const err = await verifySpaceCredential(headers, {
			audience: SERVICE,
			getSigningKey: () => {
				throw boom;
			},
		}).catch((e) => e);
		expect(err).toBe(boom);
		expect(err).not.toBeInstanceOf(SpaceCredentialError);

		await expect(
			verifySpaceCredential(headers, {
				audience: 'did:bad:not valid',
				getSigningKey: vi.fn(),
			}),
		).rejects.toThrow(TypeError);

		await expect(
			verifySpaceCredential(headers, {
				audience: SERVICE,
				space: 'at:space/did:bad:not valid/com.example.a/bad space',
				getSigningKey: vi.fn(),
			}),
		).rejects.toThrow(TypeError);
	});
});
