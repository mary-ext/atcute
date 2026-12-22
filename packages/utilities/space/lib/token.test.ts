import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable, parseDidKey } from '@atcute/crypto';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { type Claims, signJwt } from './_test-util/jwt.ts';
import { SpaceTokenError, type SpaceTokenErrorCode } from './errors.ts';
import {
	CLIENT_ATTESTATION_TYP,
	CLOCK_SKEW_SEC,
	DELEGATION_TOKEN_TYP,
	SPACE_CREDENTIAL_TYP,
	type SpaceTokenType,
	buildClientAttestation,
	createClientAttestation,
	createDelegationToken,
	createSpaceCredential,
	parseSpaceToken,
	spaceHostAud,
	verifySpaceToken,
} from './token.ts';

const SPACE: SpaceRef = 'at:space/did:example:space/app.bsky.group/test';
const USER: Did = 'did:example:alice';
const AUTHORITY: Did = 'did:example:space';
const SPACE_HOST = spaceHostAud(AUTHORITY);
const CLIENT_ID = 'https://app.example.com/client-metadata.json';

const now = () => Math.floor(Date.now() / 1000);

describe('space JWT tokens', () => {
	it('creates and verifies delegation, credential, and client attestation tokens', async () => {
		const userKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const clientKey = await P256PrivateKeyExportable.createKeypair();
		const holderKey = await P256PrivateKeyExportable.createKeypair();

		const userDid = await userKey.exportPublicKey('did');
		const authorityDid = await authorityKey.exportPublicKey('did');
		const clientDid = await clientKey.exportPublicKey('did');
		const holderDid = await holderKey.exportPublicKey('did');

		// delegation
		const delegationJwt = await createDelegationToken({
			iss: USER,
			sub: SPACE,
			aud: SPACE_HOST,
			keypair: userKey,
		});
		const delegation = await verifySpaceToken('delegation', delegationJwt, {
			getSigningKey: () => userDid,
			aud: SPACE_HOST,
			sub: SPACE,
		});
		expect(delegation.header).toEqual({
			alg: 'ES256K',
			typ: DELEGATION_TOKEN_TYP,
			kid: '#atproto',
		});
		expect(delegation.payload.exp - delegation.payload.iat).toBe(60);
		expect(delegation.payload.jti).toMatch(/^[0-9a-f]{32}$/);

		// credential
		const credJwt = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: holderDid,
			keypair: authorityKey,
		});
		const cred = await verifySpaceToken('credential', credJwt, {
			getSigningKey: () => authorityDid,
			sub: SPACE,
		});
		expect(cred.header).toEqual({
			alg: 'ES256K',
			typ: SPACE_CREDENTIAL_TYP,
			kid: '#atproto',
		});
		expect(cred.payload.cnf).toEqual({ kid: holderDid });
		expect(cred.payload.exp - cred.payload.iat).toBe(600);

		// client attestation
		const unsigned = buildClientAttestation({ clientId: CLIENT_ID, aud: SPACE_HOST, kid: 'key-1' });
		expect(unsigned.header).toEqual({ typ: CLIENT_ATTESTATION_TYP, kid: 'key-1' });

		const attestJwt = await createClientAttestation({
			clientId: CLIENT_ID,
			aud: SPACE_HOST,
			kid: 'key-1',
			keypair: clientKey,
		});
		const attest = await verifySpaceToken('client_attestation', attestJwt, {
			getSigningKey: () => clientDid,
			aud: SPACE_HOST,
		});
		expect(attest.header).toEqual({
			alg: 'ES256',
			typ: CLIENT_ATTESTATION_TYP,
			kid: 'key-1',
		});
		expect(attest.payload.iss).toBe(CLIENT_ID);
		expect(attest.payload.sub).toBe(CLIENT_ID);
	});

	it('retries once with forceRefresh on signing key rotation (including across curves)', async () => {
		const oldKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const rotatedKey = await P256PrivateKeyExportable.createKeypair();
		const holderKey = await P256PrivateKeyExportable.createKeypair();

		const oldDid = await oldKey.exportPublicKey('did');
		const rotatedDid = await rotatedKey.exportPublicKey('did');
		const holderDid = await holderKey.exportPublicKey('did');

		const jwt = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: holderDid,
			keypair: rotatedKey,
		});

		const getSigningKey = vi.fn().mockResolvedValueOnce(oldDid).mockResolvedValueOnce(rotatedDid);

		const res = await verifySpaceToken('credential', jwt, { getSigningKey });
		expect(res.payload.iss).toBe(AUTHORITY);
		expect(getSigningKey.mock.calls).toEqual([
			[AUTHORITY, false],
			[AUTHORITY, true],
		]);
	});

	it('enforces lifetime bounds and structure', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityDid = await authorityKey.exportPublicKey('did');
		const holderDid = await (await P256PrivateKeyExportable.createKeypair()).exportPublicKey('did');

		expect(() =>
			createSpaceCredential({
				iss: AUTHORITY,
				sub: SPACE,
				keyId: holderDid,
				keypair: authorityKey,
				expiresIn: 3601,
			}),
		).toThrow(/invalid space credential lifetime/);

		// enforces optional maxAge cap
		const longDelegation = await createDelegationToken({
			iss: USER,
			sub: SPACE,
			aud: SPACE_HOST,
			keypair: authorityKey,
			expiresIn: 600,
		});
		await expect(
			verifySpaceToken('delegation', longDelegation, {
				getSigningKey: () => authorityDid,
				aud: SPACE_HOST,
				sub: SPACE,
				maxAge: 300,
			}),
		).rejects.toMatchObject({ code: 'BadJwt' });

		// malformed JWT
		expect(() => parseSpaceToken('credential', 'not-a-jwt')).toThrow(SpaceTokenError);
	});

	it('accepts parsed FoundPublicKey values from getSigningKey', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const holderKey = await P256PrivateKeyExportable.createKeypair();
		const authorityFound = parseDidKey(await authorityKey.exportPublicKey('did'));

		const jwt = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: await holderKey.exportPublicKey('did'),
			keypair: authorityKey,
		});

		const verified = await verifySpaceToken('credential', jwt, {
			getSigningKey: () => authorityFound,
			sub: SPACE,
		});
		expect(verified.payload.iss).toBe(AUTHORITY);
	});

	describe('rejections', () => {
		let key: P256PrivateKeyExportable;
		let keyDid: string;

		beforeAll(async () => {
			key = await P256PrivateKeyExportable.createKeypair();
			keyDid = await key.exportPublicKey('did');
		});

		/** signs a token that's valid, other than for the given changes */
		const signToken = async (
			type: SpaceTokenType,
			{ header, payload }: { header?: Claims; payload?: Claims },
		): Promise<string> => {
			const base = {
				delegation: { iss: USER, sub: SPACE, aud: SPACE_HOST, iat: now(), exp: now() + 60 },
				credential: { iss: AUTHORITY, sub: SPACE, cnf: { kid: keyDid }, iat: now(), exp: now() + 600 },
				client_attestation: {
					iss: CLIENT_ID,
					sub: CLIENT_ID,
					aud: SPACE_HOST,
					iat: now(),
					exp: now() + 60,
				},
			}[type];
			const typ = {
				delegation: DELEGATION_TOKEN_TYP,
				credential: SPACE_CREDENTIAL_TYP,
				client_attestation: CLIENT_ATTESTATION_TYP,
			}[type];

			return signJwt(key, {
				header: { typ, ...header },
				payload: { jti: 'f00d', ...base, ...payload },
			});
		};

		const verify = (type: SpaceTokenType, jwt: string): Promise<unknown> => {
			return verifySpaceToken(type, jwt, {
				getSigningKey: () => keyDid,
				...(type === 'credential' ? undefined : { aud: SPACE_HOST }),
				...(type === 'client_attestation' ? undefined : { sub: SPACE }),
			});
		};

		it.each(['delegation', 'credential', 'client_attestation'] as const)(
			'accepts an unchanged %s token',
			async (type) => {
				await expect(verify(type, await signToken(type, {}))).resolves.toBeDefined();
			},
		);

		it.each<[SpaceTokenType, string, { header?: Claims; payload?: Claims }, SpaceTokenErrorCode]>([
			// one type of token must never pass for another
			['credential', 'delegation typ', { header: { typ: DELEGATION_TOKEN_TYP } }, 'BadJwtType'],
			['delegation', 'credential typ', { header: { typ: SPACE_CREDENTIAL_TYP } }, 'BadJwtType'],
			['client_attestation', 'delegation typ', { header: { typ: DELEGATION_TOKEN_TYP } }, 'BadJwtType'],
			['credential', 'plain JWT typ', { header: { typ: 'JWT' } }, 'BadJwtType'],

			['credential', 'missing alg', { header: { alg: undefined } }, 'BadJwt'],
			['credential', 'another kid', { header: { kid: '#other' } }, 'BadJwt'],
			['delegation', 'another kid', { header: { kid: '#other' } }, 'BadJwt'],

			['delegation', 'missing iss', { payload: { iss: undefined } }, 'BadJwtIss'],
			['delegation', 'missing sub', { payload: { sub: '' } }, 'BadJwtSub'],
			['delegation', 'another sub', { payload: { sub: `${SPACE}2` } }, 'BadJwtSub'],
			['delegation', 'missing aud', { payload: { aud: undefined } }, 'BadJwtAudience'],
			['delegation', 'another aud', { payload: { aud: 'did:example:other#atproto_pds' } }, 'BadJwtAudience'],
			['delegation', 'missing jti', { payload: { jti: undefined } }, 'BadJwt'],
			['delegation', 'missing exp', { payload: { exp: undefined } }, 'BadJwt'],
			['delegation', 'exp as a string', { payload: { exp: '9999999999' } }, 'BadJwt'],

			['credential', 'missing cnf', { payload: { cnf: undefined } }, 'BadJwtCnf'],
			['credential', 'cnf that is not a DID', { payload: { cnf: { kid: 'key-1' } } }, 'BadJwtCnf'],
			['credential', 'missing iat', { payload: { iat: undefined } }, 'BadJwt'],
			['credential', 'exp before iat', { payload: { iat: now() + 700 } }, 'BadJwt'],
			['credential', 'lifetime over the limit', { payload: { exp: now() + 3700 } }, 'BadJwt'],
			[
				'credential',
				'exp past the clock skew',
				{ payload: { iat: now() - 600, exp: now() - CLOCK_SKEW_SEC } },
				'JwtExpired',
			],
			['credential', 'iat in the future', { payload: { iat: now() + 300 } }, 'BadJwt'],

			[
				'client_attestation',
				'iss other than sub',
				{ payload: { iss: 'https://other.example' } },
				'BadJwtIss',
			],
		])('rejects a %s token with %s', async (type, _name, changes, code) => {
			await expect(verify(type, await signToken(type, changes))).rejects.toMatchObject({ code });
		});

		it('rejects a token signed by another key', async () => {
			const jwt = await signToken('credential', {});
			const other = await (await P256PrivateKeyExportable.createKeypair()).exportPublicKey('did');

			await expect(verifySpaceToken('credential', jwt, { getSigningKey: () => other })).rejects.toMatchObject(
				{ code: 'BadJwtSignature' },
			);
		});

		it('rejects a token whose claims were altered', async () => {
			const [header, , signature] = (await signToken('delegation', {})).split('.');
			const [, payload] = (await signToken('delegation', { payload: { jti: 'beef' } })).split('.');

			await expect(verify('delegation', `${header}.${payload}.${signature}`)).rejects.toMatchObject({
				code: 'BadJwtSignature',
			});
		});
	});
});
