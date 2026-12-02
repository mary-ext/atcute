import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable, parseDidKey } from '@atcute/crypto';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { fromBase64Url, toBase64Url } from '@atcute/multibase';
import { decodeUtf8From, encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it, vi } from 'vitest';

import { SpaceTokenError } from './errors.ts';
import {
	CLIENT_ATTESTATION_TYP,
	CLOCK_SKEW_SEC,
	DELEGATION_TOKEN_TYP,
	SPACE_CREDENTIAL_TYP,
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
		const attest = await verifySpaceToken('clientAttestation', attestJwt, {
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

	it('enforces lifetime bounds, clock skew, and structural claims', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityDid = await authorityKey.exportPublicKey('did');
		const holderDid = await (await P256PrivateKeyExportable.createKeypair()).exportPublicKey('did');

		expect(() =>
			createSpaceCredential({
				iss: AUTHORITY,
				sub: SPACE,
				keyId: holderDid,
				keypair: authorityKey,
				expiresInSec: 3601,
			}),
		).toThrow(/invalid space credential lifetime/);

		// tamper expiration past clock skew
		const jwt = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: holderDid,
			keypair: authorityKey,
		});
		const parts = jwt.split('.');
		const hB64 = parts[0]!;
		const pB64 = parts[1]!;
		const payload = JSON.parse(decodeUtf8From(fromBase64Url(pB64)));
		const expiredPayload = { ...payload, iat: now() - 600, exp: now() - CLOCK_SKEW_SEC };
		const signingInput = `${hB64}.${toBase64Url(encodeUtf8(JSON.stringify(expiredPayload)))}`;
		const sig = await authorityKey.sign(encodeUtf8(signingInput));
		const expiredJwt = `${signingInput}.${toBase64Url(sig)}`;

		await expect(
			verifySpaceToken('credential', expiredJwt, {
				getSigningKey: () => authorityDid,
			}),
		).rejects.toMatchObject({ code: 'JwtExpired' });

		// enforces optional maxAgeSec cap
		const longDelegation = await createDelegationToken({
			iss: USER,
			sub: SPACE,
			aud: SPACE_HOST,
			keypair: authorityKey,
			expiresInSec: 600,
		});
		await expect(
			verifySpaceToken('delegation', longDelegation, {
				getSigningKey: () => authorityDid,
				aud: SPACE_HOST,
				sub: SPACE,
				maxAgeSec: 300,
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
});
