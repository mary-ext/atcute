import { Client, simpleFetchHandler } from '@atcute/client';
import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { createSpaceCredential, parseSpaceToken, verifySpaceToken } from '@atcute/space/token';

import { describe, expect, it, vi } from 'vitest';

import {
	cacheSpaceCredentialProvider,
	clientAttestationProviderFromKeypair,
	createSpaceCredentialProvider,
	delegationTokenProviderFromClient,
	onceDelegationTokenProvider,
} from './credentials.ts';
import { SpaceDelegationSpentError, SpaceHostResolutionError } from './errors.ts';

const AUTHORITY: Did = 'did:example:authority';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;

const makeDidDoc = (did: Did, pds?: string): DidDocument => ({
	'@context': ['https://www.w3.org/ns/did/v1'],
	id: did,
	service: pds ? [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] : [],
});

describe('space credential providers', () => {
	it('exchanges delegation + client attestation + notify at authority PDS and caches credentials', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const clientKey = await P256PrivateKeyExportable.createKeypair();
		const clientDidKey = await clientKey.exportPublicKey('did');

		const authorizeCalls: Record<string, unknown>[] = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith('/xrpc/com.atproto.space.authorizeSpaceSync')) {
				const body: {
					space: string;
					credentialKey: `did:key:${string}`;
					delegationToken?: string;
					clientAttestation?: string;
					notify?: { endpoint: string; token: string };
				} = await new Request(input, init).json();
				authorizeCalls.push(body);

				// verify client attestation
				const attest = await verifySpaceToken('clientAttestation', String(body.clientAttestation), {
					getSigningKey: () => clientDidKey,
					aud: `${AUTHORITY}#atproto_pds`,
				});
				expect(attest.payload.iss).toBe('https://app.example/client-metadata.json');

				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
					expiresInSec: 600,
				});

				return Response.json({ credential: jwt, spaceRev: '3kbcq3p7ad42b' });
			}
			return new Response('not found', { status: 404 });
		};

		const didResolver: DidDocumentResolver = {
			resolve: vi.fn(async (did) => makeDidDoc(did, 'https://authority.example')),
		};

		const base = createSpaceCredentialProvider({
			didResolver,
			delegationTokenProvider: onceDelegationTokenProvider('delegation.jwt.token'),
			clientAttestationProvider: clientAttestationProviderFromKeypair({
				clientId: 'https://app.example/client-metadata.json',
				keypair: clientKey,
				kid: 'k1',
			}),
			notifyRegistrationProvider: async () => ({
				endpoint: 'https://syncer.example',
				token: 'secret-token',
			}),
			fetch: mockFetch,
		});

		const cached = cacheSpaceCredentialProvider(base);

		// concurrent requests deduplicate into a single authorizeSpaceSync call
		const [c1, c2] = await Promise.all([cached.getCredential(SPACE), cached.getCredential(SPACE)]);
		expect(c1).toBe(c2);
		expect(authorizeCalls).toHaveLength(1);
		expect(authorizeCalls[0]).toMatchObject({
			space: SPACE,
			delegationToken: 'delegation.jwt.token',
			notify: { endpoint: 'https://syncer.example', token: 'secret-token' },
		});
		expect(c1.spaceRev).toBe('3kbcq3p7ad42b');
		expect(parseSpaceToken('credential', c1.token).payload.sub).toBe(SPACE);

		// after invalidation, onceDelegationTokenProvider refuses a second exchange
		cached.invalidate?.(SPACE);
		await expect(cached.getCredential(SPACE)).rejects.toThrow(SpaceDelegationSpentError);
	});

	it('fetches delegation tokens via delegationTokenProviderFromClient', async () => {
		const userClient = new Client({
			handler: simpleFetchHandler({
				service: 'https://user-pds.example',
				fetch: async (input) => {
					const url = new URL(
						typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
					);
					expect(url.pathname).toBe('/xrpc/com.atproto.space.getDelegationToken');
					expect(url.searchParams.get('space')).toBe(SPACE);
					return Response.json({ token: 'minted-delegation' });
				},
			}),
		});

		const provider = delegationTokenProviderFromClient(userClient);
		expect(await provider(SPACE)).toBe('minted-delegation');
	});

	it('validates #atproto_pds URLs (requires https: or loopback http:)', async () => {
		const noPds = createSpaceCredentialProvider({
			didResolver: { resolve: async (did) => makeDidDoc(did) },
		});
		await expect(noPds.getCredential(SPACE)).rejects.toThrow(SpaceHostResolutionError);

		const unsafeHttp = createSpaceCredentialProvider({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'http://authority.example') },
		});
		await expect(unsafeHttp.getCredential(SPACE)).rejects.toThrow(/expected https:/);

		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const loopback = createSpaceCredentialProvider({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'http://localhost:3000') },
			fetch: async (input, init) => {
				const body: { credentialKey: `did:key:${string}` } = await new Request(input, init).json();
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt });
			},
		});
		const cred = await loopback.getCredential(SPACE);
		expect(cred.space).toBe(SPACE);
	});
});
