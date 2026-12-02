import { Client, simpleFetchHandler } from '@atcute/client';
import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { SpaceTokenError } from '@atcute/space';
import { createSpaceCredential, parseSpaceToken, verifySpaceToken } from '@atcute/space/token';

import { describe, expect, it, vi } from 'vitest';

import {
	cacheSpaceCredentialProvider,
	clientAttestationProviderFromKeypair,
	clientAttestationProviderFromSigner,
	createSpaceCredentialProvider,
	delegationTokenProviderFromClient,
	delegationTokenProviderFromKeypair,
} from './credentials.ts';
import { SpaceHostResolutionError } from './errors.ts';

const AUTHORITY: Did = 'did:example:authority';
const APP_DID: Did = 'did:web:app.example';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;
const SPACE_2: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/random`;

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
					space: SpaceRef;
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
					sub: body.space,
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
			delegationTokenProvider: async () => 'delegation.jwt.token',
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

		// clear() evicts all cached credentials
		cached.clear?.();
		const c3 = await cached.getCredential(SPACE);
		expect(c3).not.toBe(c1);
		expect(authorizeCalls).toHaveLength(2);
	});

	it('does not cache stale in-flight credentials after clear()', async () => {
		let resolveFirst!: (cred: Awaited<ReturnType<typeof cached.getCredential>>) => void;
		let callCount = 0;

		const keypair = await P256PrivateKeyExportable.createKeypair();
		const keyId = await keypair.exportPublicKey('did');
		const makeCred = (token: string) => ({
			token,
			space: SPACE,
			keypair,
			keyId,
			issuedAt: Date.now(),
			expiresAt: Date.now() + 60_000,
		});

		const cached = cacheSpaceCredentialProvider({
			getCredential() {
				callCount++;
				if (callCount === 1) {
					return new Promise((resolve) => {
						resolveFirst = resolve;
					});
				}
				return Promise.resolve(makeCred('fresh-token'));
			},
		});

		const firstPromise = cached.getCredential(SPACE);
		cached.clear?.();
		resolveFirst(makeCred('stale-token'));
		await firstPromise;

		const next = await cached.getCredential(SPACE);
		expect(next.token).toBe('fresh-token');
		expect(callCount).toBe(2);
	});

	it('caps renewal leeway for short-lived credentials and bounds cache size', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let calls = 0;

		const mockFetch: typeof fetch = async (input, init) => {
			calls++;
			const body: { space: SpaceRef; credentialKey: `did:key:${string}` } = await new Request(
				input,
				init,
			).json();
			const jwt = await createSpaceCredential({
				iss: AUTHORITY,
				sub: body.space,
				keyId: body.credentialKey,
				keypair: authorityKey,
				expiresInSec: 10, // shorter than default 15s leeway
			});
			return Response.json({ credential: jwt });
		};

		const cached = cacheSpaceCredentialProvider(
			createSpaceCredentialProvider({
				didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
				fetch: mockFetch,
			}),
			{ leewayMs: 15_000, maxEntries: 1 },
		);

		const a1 = await cached.getCredential(SPACE);
		const a2 = await cached.getCredential(SPACE);
		expect(a1).toBe(a2);
		expect(calls).toBe(1);

		// inserting SPACE_2 evicts SPACE under maxEntries: 1
		await cached.getCredential(SPACE_2);
		expect(calls).toBe(2);
		const a3 = await cached.getCredential(SPACE);
		expect(a3).not.toBe(a1);
		expect(calls).toBe(3);
	});

	it('rejects credentials whose cnf.kid does not match the requested key', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const wrongHolderKey = await P256PrivateKeyExportable.createKeypair();
		const wrongHolderDid = await wrongHolderKey.exportPublicKey('did');

		const provider = createSpaceCredentialProvider({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			fetch: async () => {
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: wrongHolderDid,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt });
			},
		});

		await expect(provider.getCredential(SPACE)).rejects.toThrow(SpaceTokenError);
	});

	it('supports custom JWT signers via clientAttestationProviderFromSigner', async () => {
		const sign = vi.fn(async (unsigned) => {
			expect(unsigned.header).toEqual({ typ: 'atproto-client-attestation+jwt', kid: 'kms-1' });
			expect(unsigned.payload.iss).toBe('https://app.example/client-metadata.json');
			expect(unsigned.payload.sub).toBe('https://app.example/client-metadata.json');
			expect(unsigned.payload.aud).toBe(`${AUTHORITY}#atproto_pds`);
			return 'signed.jwt.value';
		});

		const provider = clientAttestationProviderFromSigner({
			clientId: 'https://app.example/client-metadata.json',
			kid: 'kms-1',
			sign,
		});

		expect(await provider(`${AUTHORITY}#atproto_pds`)).toBe('signed.jwt.value');
		expect(sign).toHaveBeenCalledTimes(1);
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

	it('self-signs delegation tokens via delegationTokenProviderFromKeypair', async () => {
		const appKey = await P256PrivateKeyExportable.createKeypair();
		const appDidKey = await appKey.exportPublicKey('did');

		const provider = delegationTokenProviderFromKeypair({
			did: APP_DID,
			keypair: appKey,
		});

		const token = await provider(SPACE);
		expect(token).toBeDefined();

		const verified = await verifySpaceToken('delegation', token!, {
			getSigningKey: () => appDidKey,
			sub: SPACE,
			aud: `${AUTHORITY}#atproto_pds`,
		});
		expect(verified.payload.iss).toBe(APP_DID);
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
