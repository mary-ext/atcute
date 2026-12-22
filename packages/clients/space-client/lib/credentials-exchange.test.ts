import { Client, simpleFetchHandler } from '@atcute/client';
import { P256PrivateKeyExportable } from '@atcute/crypto';
import { SpaceTokenError } from '@atcute/space';
import { parseSpaceToken, verifySpaceToken } from '@atcute/space/token';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	AUTHORITY,
	AUTHORITY_PDS,
	type FakeAuthority,
	OTHER_SPACE,
	SPACE,
	createAuthority,
	didDoc,
	xrpcError,
} from './_test-util/authority.ts';
import {
	type AuthorizeSpaceSyncOptions,
	authorizeSpaceSync,
	clientAttestationProviderFromKeypair,
	clientAttestationProviderFromSigner,
	delegationTokenProviderFromClient,
	delegationTokenProviderFromKeypair,
} from './credentials.ts';
import {
	FailedSpaceCredentialResolutionError,
	SpaceAccessDeniedError,
	SpaceCredentialResolutionError,
	SpaceDelegationError,
	SpaceDeletedError,
	SpaceHostResolutionError,
	SpaceSuspendedError,
	SpaceTokenRejectedError,
} from './errors.ts';

const CLIENT_ID = 'https://app.example/client-metadata.json';

let authority: FakeAuthority;

beforeEach(async () => {
	authority = await createAuthority();
});

const authorize = (options?: Partial<AuthorizeSpaceSyncOptions>) => {
	return authorizeSpaceSync(SPACE, {
		didResolver: authority.didResolver,
		fetch: authority.fetch,
		...options,
	});
};

/** provides `<name>-1`, `<name>-2`, ... */
const countingProvider = (name: string) => {
	let count = 0;
	return async () => `${name}-${++count}`;
};

/** provides different tokens each time */
const providers = () => ({
	delegationTokenProvider: countingProvider('del'),
	clientAttestationProvider: countingProvider('att'),
});

describe('authorizeSpaceSync()', () => {
	it('exchanges everything provided for a credential', async () => {
		const notify = { endpoint: 'https://syncer.example', token: 'secret-token' } as const;
		const credential = await authorize({
			delegationTokenProvider: async () => 'delegation',
			clientAttestationProvider: async () => 'attestation',
			notifyRegistrationProvider: async () => notify,
		});

		expect(authority.calls).toEqual([
			{
				origin: AUTHORITY_PDS,
				space: SPACE,
				credentialKey: credential.keyId,
				delegationToken: 'delegation',
				clientAttestation: 'attestation',
				notify,
			},
		]);

		const { payload } = parseSpaceToken('credential', credential.token);
		expect(payload).toMatchObject({ iss: AUTHORITY, sub: SPACE, cnf: { kid: credential.keyId } });
		expect(credential).toMatchObject({
			space: SPACE,
			spaceRev: '3kbcq3p7ad42b',
			issuedAt: payload.iat * 1_000,
			expiresAt: payload.exp * 1_000,
		});
		await expect(credential.keypair.exportPublicKey('did')).resolves.toBe(credential.keyId);
	});

	it.each([
		{ name: 'a minute before expiry by default', expiresIn: 600, leeway: undefined, before: 60_000 },
		{ name: 'ahead of expiry by the given leeway', expiresIn: 600, leeway: 120_000, before: 120_000 },
		{ name: 'halfway through a short lifetime', expiresIn: 20, leeway: undefined, before: 10_000 },
	])('recommends renewing $name', async ({ expiresIn, leeway, before }) => {
		authority.mint = { expiresIn };
		const credential = await authorize({ leeway });

		expect(credential.renewAt).toBe(credential.expiresAt - before);
	});

	it.each([
		{ error: 'SpaceDeleted', type: SpaceDeletedError, fields: {} },
		{ error: 'SpaceNotFound', type: SpaceAccessDeniedError, fields: { reason: 'not_found' } },
		{
			error: 'AccountNotAuthorized',
			type: SpaceAccessDeniedError,
			fields: { reason: 'account_not_authorized' },
		},
		{ error: 'AppNotAuthorized', type: SpaceAccessDeniedError, fields: { reason: 'app_not_authorized' } },
		{ error: 'NotAuthorized', type: SpaceAccessDeniedError, fields: { reason: 'not_authorized' } },
		{ error: 'RepoTakendown', type: SpaceSuspendedError, fields: { reason: 'takendown' } },
		{ error: 'RepoDeactivated', type: SpaceSuspendedError, fields: { reason: 'deactivated' } },
		{ error: 'RepoSuspended', type: SpaceSuspendedError, fields: { reason: 'suspended' } },
		{ error: 'InvalidDelegationToken', type: SpaceTokenRejectedError, fields: { tokenType: 'delegation' } },
		{
			error: 'InvalidClientAttestation',
			type: SpaceTokenRejectedError,
			fields: { tokenType: 'client_attestation' },
		},
		{ error: 'RegistrationNotConfirmed', type: FailedSpaceCredentialResolutionError, fields: {} },
	])('translates $error', async ({ error, type, fields }) => {
		authority.intercept = () => xrpcError(error);
		const result = authorize();

		await expect(result).rejects.toThrow(type);
		await expect(result).rejects.toThrow(SpaceCredentialResolutionError);
		await expect(result).rejects.toMatchObject({ space: SPACE, cause: { error }, ...fields });
	});

	// accepting any of these would let an authority hand out something other than what was asked for
	it.each([
		['issuer', 'BadJwtIss', { iss: 'did:example:mallory' as const }],
		['space', 'BadJwtSub', { sub: OTHER_SPACE }],
		['holder key', 'BadJwtCnf', undefined],
	])('rejects a credential for another %s', async (_name, code, mint) => {
		const other = await P256PrivateKeyExportable.createKeypair();
		authority.mint = mint ?? { keyId: await other.exportPublicKey('did') };

		const result = authorize();
		await expect(result).rejects.toThrow(FailedSpaceCredentialResolutionError);
		await expect(result).rejects.toMatchObject({ cause: { code } });
		await expect(result).rejects.toHaveProperty('cause', expect.any(SpaceTokenError));
	});

	it('reports a failing delegation token provider', async () => {
		const cause = new Error('user PDS unreachable');
		const result = authorize({ delegationTokenProvider: () => Promise.reject(cause) });

		await expect(result).rejects.toThrow(SpaceDelegationError);
		await expect(result).rejects.toMatchObject({ space: SPACE, cause });
		expect(authority.calls).toEqual([]);
	});

	it.each(['clientAttestationProvider', 'notifyRegistrationProvider'])(
		'reports a failing %s',
		async (name) => {
			const cause = new Error('unavailable');
			const result = authorize({ [name]: () => Promise.reject(cause) });

			await expect(result).rejects.toThrow(FailedSpaceCredentialResolutionError);
			await expect(result).rejects.toMatchObject({ space: SPACE, cause });
		},
	);

	it.each(['InvalidDelegationToken', 'InvalidClientAttestation'])(
		'tries once more with fresh tokens on %s',
		async (error) => {
			authority.intercept = () => (authority.calls.length === 1 ? xrpcError(error) : undefined);
			await authorize(providers());
			// tokens are single-use, so neither may be sent again
			expect(authority.calls).toMatchObject([
				{ delegationToken: 'del-1', clientAttestation: 'att-1' },
				{ delegationToken: 'del-2', clientAttestation: 'att-2' },
			]);

			authority.calls.length = 0;
			authority.intercept = () => xrpcError(error);
			await expect(authorize(providers())).rejects.toThrow(SpaceTokenRejectedError);
			expect(authority.calls).toHaveLength(2);
		},
	);

	it('looks for the authority again in case it has moved', async () => {
		authority.intercept = () => (authority.calls.length === 1 ? xrpcError('SpaceNotFound') : undefined);
		await authorize({
			didResolver: {
				resolve: async (did, options) => {
					return didDoc(did, { pds: options?.noCache ? 'https://new.example' : 'https://old.example' });
				},
			},
			delegationTokenProvider: countingProvider('del'),
		});

		expect(authority.calls).toMatchObject([
			{ origin: 'https://old.example', delegationToken: 'del-1' },
			{ origin: 'https://new.example', delegationToken: 'del-2' },
		]);
	});

	it.each([
		['no PDS', undefined, 'no_pds'],
		['an insecure PDS', 'http://authority.example', 'invalid_pds'],
	])('refuses an authority with %s', async (_name, pds, reason) => {
		const result = authorize({ didResolver: { resolve: async (did) => didDoc(did, { pds }) } });

		await expect(result).rejects.toThrow(FailedSpaceCredentialResolutionError);
		await expect(result).rejects.toHaveProperty('cause', expect.any(SpaceHostResolutionError));
		await expect(result).rejects.toMatchObject({ cause: { reason } });
		expect(authority.calls).toEqual([]);
	});

	it('allows an insecure PDS on loopback', async () => {
		const didResolver = {
			resolve: async () => didDoc(AUTHORITY, { pds: 'http://localhost:3000' }),
		};

		await authorize({ didResolver });
		expect(authority.calls[0]!.origin).toBe('http://localhost:3000');
	});

	it('rethrows the abort reason as is', async () => {
		const reason = new Error('aborted');
		const controller = new AbortController();

		await expect(authorize({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);

		authority.intercept = () => {
			controller.abort(reason);
			throw reason;
		};
		await expect(authorize({ signal: controller.signal })).rejects.toBe(reason);
	});
});

describe('token providers', () => {
	const AUDIENCE = `${AUTHORITY}#atproto_pds` as const;

	it('delegationTokenProviderFromClient() asks the user’s PDS', async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ token: 'minted' }));
		const client = new Client({ handler: simpleFetchHandler({ service: 'https://user.example', fetch }) });

		await expect(delegationTokenProviderFromClient(client)(SPACE)).resolves.toBe('minted');
		expect(fetch.mock.calls[0]![0]).toBe(
			`https://user.example/xrpc/com.atproto.space.getDelegationToken?${new URLSearchParams({ space: SPACE })}`,
		);
	});

	it('delegationTokenProviderFromKeypair() signs for the authority', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const token = await delegationTokenProviderFromKeypair({ did: 'did:web:app.example', keypair })(SPACE);

		const { payload } = await verifySpaceToken('delegation', token!, {
			getSigningKey: () => keypair.exportPublicKey('did'),
			sub: SPACE,
			aud: AUDIENCE,
		});
		expect(payload.iss).toBe('did:web:app.example');
	});

	it('clientAttestationProviderFromKeypair() signs for the audience', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const provider = clientAttestationProviderFromKeypair({ clientId: CLIENT_ID, keypair, kid: 'k1' });

		const { header, payload } = await verifySpaceToken('client_attestation', (await provider(AUDIENCE))!, {
			getSigningKey: () => keypair.exportPublicKey('did'),
			aud: AUDIENCE,
		});
		expect(header.kid).toBe('k1');
		expect(payload.iss).toBe(CLIENT_ID);
	});

	it('clientAttestationProviderFromSigner() leaves signing to the caller', async () => {
		const sign = vi.fn(async () => 'signed.jwt.value');
		const provider = clientAttestationProviderFromSigner({ clientId: CLIENT_ID, kid: 'kms-1', sign });
		const options = { signal: new AbortController().signal };

		await expect(provider(AUDIENCE, options)).resolves.toBe('signed.jwt.value');
		expect(sign).toHaveBeenCalledExactlyOnceWith(
			{
				header: { typ: 'atproto-client-attestation+jwt', kid: 'kms-1' },
				payload: expect.objectContaining({ iss: CLIENT_ID, sub: CLIENT_ID, aud: AUDIENCE }),
			},
			options,
		);
	});
});
