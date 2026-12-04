import { Client, simpleFetchHandler } from '@atcute/client';
import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable, parseDidKey } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { DidDocumentResolver } from '@atcute/identity-resolver';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { SpaceTokenError } from '@atcute/space';
import { verifySpaceCredential } from '@atcute/space/credential';
import { createSpaceCredential, parseSpaceToken, verifySpaceToken } from '@atcute/space/token';

import { describe, expect, it, vi } from 'vitest';

import {
	type SpaceCredential,
	SpaceCredentialKeepalive,
	type SpaceCredentialResolver,
	XrpcSpaceCredentialResolver,
	authorizeSpaceSync,
	clientAttestationProviderFromKeypair,
	clientAttestationProviderFromSigner,
	credentialHeaders,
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

const AUTHORITY: Did = 'did:example:authority';
const APP_DID: Did = 'did:web:app.example';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;
const SPACE_2: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/random`;

const makeDidDoc = (did: Did, pds?: string): DidDocument => ({
	'@context': ['https://www.w3.org/ns/did/v1'],
	id: did,
	service: pds ? [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] : [],
});

const makeErrorResolver = (error: string) =>
	new XrpcSpaceCredentialResolver({
		didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
		fetch: async () => Response.json({ error, message: error }, { status: 400 }),
	});

describe('space credential resolver', () => {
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

				const attest = await verifySpaceToken('client_attestation', String(body.clientAttestation), {
					getSigningKey: () => clientDidKey,
					aud: `${AUTHORITY}#atproto_pds`,
				});
				expect(attest.payload.iss).toBe('https://app.example/client-metadata.json');

				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: body.space,
					keyId: body.credentialKey,
					keypair: authorityKey,
					expiresIn: 600,
				});

				return Response.json({ credential: jwt, spaceRev: '3kbcq3p7ad42b' });
			}
			return new Response('not found', { status: 404 });
		};

		const didResolver: DidDocumentResolver = {
			resolve: vi.fn(async (did) => makeDidDoc(did, 'https://authority.example')),
		};

		const resolver = new XrpcSpaceCredentialResolver({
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

		// concurrent requests deduplicate into a single authorizeSpaceSync call
		const [c1, c2] = await Promise.all([resolver.resolve(SPACE), resolver.resolve(SPACE)]);
		expect(c1).toBe(c2);
		expect(authorizeCalls).toHaveLength(1);
		expect(authorizeCalls[0]).toMatchObject({
			space: SPACE,
			delegationToken: 'delegation.jwt.token',
			notify: { endpoint: 'https://syncer.example', token: 'secret-token' },
		});
		expect(c1.spaceRev).toBe('3kbcq3p7ad42b');
		expect(parseSpaceToken('credential', c1.token).payload.sub).toBe(SPACE);

		// evict() drops the cached entry for that space
		resolver.evict(SPACE);
		const c3 = await resolver.resolve(SPACE);
		expect(c3).not.toBe(c1);
		expect(authorizeCalls).toHaveLength(2);
	});

	it('does not cache stale in-flight credentials after evict()', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let releaseFirst!: () => void;
		let callCount = 0;

		const resolver = new XrpcSpaceCredentialResolver({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			fetch: async (input, init) => {
				callCount++;
				const body: { credentialKey: `did:key:${string}` } = await new Request(input, init).json();
				if (callCount === 1) {
					await new Promise<void>((resolve) => {
						releaseFirst = resolve;
					});
				}
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
					expiresIn: 600,
				});
				return Response.json({ credential: jwt });
			},
		});

		const firstPromise = resolver.resolve(SPACE);
		await vi.waitFor(() => {
			expect(releaseFirst).toBeDefined();
		});
		resolver.evict(SPACE);
		releaseFirst();
		const first = await firstPromise;

		const next = await resolver.resolve(SPACE);
		expect(next).not.toBe(first);
		expect(callCount).toBe(2);
	});

	it('supports compare-and-evict and deduplicates concurrent forced refreshes', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let callCount = 0;
		let delegationCount = 0;
		let releaseRefresh: (() => void) | undefined;
		let holdNext = false;

		const resolver = new XrpcSpaceCredentialResolver({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			delegationTokenProvider: async () => `del-${++delegationCount}`,
			fetch: async (input, init) => {
				callCount++;
				const body: { credentialKey: `did:key:${string}` } = await new Request(input, init).json();
				if (holdNext) {
					holdNext = false;
					await new Promise<void>((resolve) => {
						releaseRefresh = resolve;
					});
				}
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
					expiresIn: 600,
				});
				return Response.json({ credential: jwt });
			},
		});

		const first = await resolver.resolve(SPACE);
		expect(callCount).toBe(1);

		// concurrent forced refreshes coalesce into a single authorizeSpaceSync exchange
		holdNext = true;
		const forcedA = resolver.resolve(SPACE, { noCache: true });
		const forcedB = resolver.resolve(SPACE, { noCache: true });
		await vi.waitFor(() => {
			expect(releaseRefresh).toBeDefined();
		});

		// compare-and-evict with the older failed credential removes the stale cache entry without
		// dropping the already-running refresh; subsequent normal callers join that same refresh
		resolver.evict(SPACE, first);
		const joined = resolver.resolve(SPACE);

		releaseRefresh!();
		const [secondA, secondB, secondJoined] = await Promise.all([forcedA, forcedB, joined]);
		expect(secondA).toBe(secondB);
		expect(secondA).toBe(secondJoined);
		expect(secondA).not.toBe(first);
		expect(callCount).toBe(2);
		expect(delegationCount).toBe(2);

		// compare-and-evict with the stale first credential does not evict the newer cached credential
		resolver.evict(SPACE, first);
		expect(await resolver.resolve(SPACE)).toBe(secondA);
		expect(callCount).toBe(2);

		// compare-and-evict with the current credential evicts it
		resolver.evict(SPACE, secondA);
		const third = await resolver.resolve(SPACE);
		expect(third).not.toBe(secondA);
		expect(callCount).toBe(3);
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
				expiresIn: 10, // shorter than default 60s leeway
			});
			return Response.json({ credential: jwt });
		};

		const resolver = new XrpcSpaceCredentialResolver({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			fetch: mockFetch,
			maxEntries: 1,
		});

		const a1 = await resolver.resolve(SPACE);
		const a2 = await resolver.resolve(SPACE);
		expect(a1).toBe(a2);
		expect(calls).toBe(1);

		// inserting SPACE_2 evicts SPACE under maxEntries: 1
		await resolver.resolve(SPACE_2);
		expect(calls).toBe(2);
		const a3 = await resolver.resolve(SPACE);
		expect(a3).not.toBe(a1);
		expect(calls).toBe(3);
	});

	it('evicts cached credentials when a refresh fails with SpaceDeletedError or SpaceAccessDeniedError', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let mode: 'ok' | 'deleted' | 'denied' = 'ok';
		let calls = 0;

		const resolver = new XrpcSpaceCredentialResolver({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			fetch: async (input, init) => {
				calls++;
				if (mode === 'deleted') {
					return Response.json({ error: 'SpaceDeleted', message: 'gone' }, { status: 400 });
				}
				if (mode === 'denied') {
					return Response.json({ error: 'AccountNotAuthorized', message: 'denied' }, { status: 400 });
				}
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

		const first = await resolver.resolve(SPACE);
		expect(calls).toBe(1);

		mode = 'deleted';
		await expect(resolver.resolve(SPACE, { noCache: true })).rejects.toThrow(SpaceDeletedError);

		// cache entry was evicted, so a normal resolve hits the network again
		mode = 'ok';
		const second = await resolver.resolve(SPACE);
		expect(second).not.toBe(first);
		expect(calls).toBe(3);

		mode = 'denied';
		await expect(resolver.resolve(SPACE, { noCache: true })).rejects.toThrow(SpaceAccessDeniedError);

		mode = 'ok';
		const third = await resolver.resolve(SPACE);
		expect(third).not.toBe(second);
		expect(calls).toBe(5);
	});

	it('classifies authority XRPC errors into typed SpaceCredentialResolutionError subclasses', async () => {
		await expect(makeErrorResolver('SpaceDeleted').resolve(SPACE)).rejects.toThrow(SpaceDeletedError);

		for (const [wire, reason] of [
			['SpaceNotFound', 'not_found'],
			['AccountNotAuthorized', 'account_not_authorized'],
			['AppNotAuthorized', 'app_not_authorized'],
			['NotAuthorized', 'not_authorized'],
		] as const) {
			const err = await makeErrorResolver(wire)
				.resolve(SPACE)
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(SpaceAccessDeniedError);
			expect(err).toBeInstanceOf(SpaceCredentialResolutionError);
			if (err instanceof SpaceAccessDeniedError) {
				expect(err.space).toBe(SPACE);
				expect(err.reason).toBe(reason);
			}
		}

		for (const [wire, reason] of [
			['RepoTakendown', 'takendown'],
			['RepoDeactivated', 'deactivated'],
			['RepoSuspended', 'suspended'],
		] as const) {
			const err = await makeErrorResolver(wire)
				.resolve(SPACE)
				.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(SpaceSuspendedError);
			if (err instanceof SpaceSuspendedError) {
				expect(err.space).toBe(SPACE);
				expect(err.reason).toBe(reason);
			}
		}

		const regErr = await makeErrorResolver('RegistrationNotConfirmed')
			.resolve(SPACE)
			.catch((e: unknown) => e);
		expect(regErr).toBeInstanceOf(FailedSpaceCredentialResolutionError);
	});

	it('wraps delegationTokenProvider failures in SpaceDelegationError', async () => {
		const pdsErr = new Error('user PDS unreachable');
		const err = await authorizeSpaceSync(SPACE, {
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			delegationTokenProvider: async () => {
				throw pdsErr;
			},
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(SpaceDelegationError);
		expect(err).toBeInstanceOf(SpaceCredentialResolutionError);
		if (err instanceof SpaceDelegationError) {
			expect(err.space).toBe(SPACE);
			expect(err.cause).toBe(pdsErr);
		}
	});

	it('retries once with fresh tokens when authority rejects delegation or client attestation', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let delCount = 0;
		let attCount = 0;
		let attempts = 0;

		const cred = await authorizeSpaceSync(SPACE, {
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			delegationTokenProvider: async () => `del-${++delCount}`,
			clientAttestationProvider: async () => `att-${++attCount}`,
			fetch: async (input, init) => {
				attempts++;
				const body: {
					credentialKey: `did:key:${string}`;
					delegationToken?: string;
					clientAttestation?: string;
				} = await new Request(input, init).json();
				if (attempts === 1) {
					expect(body.delegationToken).toBe('del-1');
					expect(body.clientAttestation).toBe('att-1');
					return Response.json({ error: 'InvalidClientAttestation' }, { status: 400 });
				}
				// both single-use tokens are freshly minted on retry
				expect(body.delegationToken).toBe('del-2');
				expect(body.clientAttestation).toBe('att-2');
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt });
			},
		});

		expect(cred.space).toBe(SPACE);
		expect(attempts).toBe(2);

		// throws SpaceTokenRejectedError if the retry also fails
		let rejectAttempts = 0;
		const err = await authorizeSpaceSync(SPACE, {
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			delegationTokenProvider: async () => 'bad-del',
			fetch: async () => {
				rejectAttempts++;
				return Response.json({ error: 'InvalidDelegationToken' }, { status: 400 });
			},
		}).catch((e: unknown) => e);

		expect(rejectAttempts).toBe(2);
		expect(err).toBeInstanceOf(SpaceTokenRejectedError);
		if (err instanceof SpaceTokenRejectedError) {
			expect(err.tokenType).toBe('delegation');
		}
	});

	it('re-resolves authority DID once on migration and retries against the new PDS', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let delCount = 0;
		const seenHosts: string[] = [];

		const cred = await authorizeSpaceSync(SPACE, {
			didResolver: {
				resolve: async (did, opts) =>
					makeDidDoc(did, opts?.noCache ? 'https://new-pds.example' : 'https://old-pds.example'),
			},
			delegationTokenProvider: async () => `del-${++delCount}`,
			fetch: async (input, init) => {
				const url = new URL(
					typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
				);
				seenHosts.push(url.origin);

				if (url.origin === 'https://old-pds.example') {
					return Response.json({ error: 'SpaceNotFound' }, { status: 400 });
				}

				const body: { credentialKey: `did:key:${string}`; delegationToken?: string } = await new Request(
					input,
					init,
				).json();
				expect(body.delegationToken).toBe('del-2');
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt });
			},
		});

		expect(cred.space).toBe(SPACE);
		expect(seenHosts).toEqual(['https://old-pds.example', 'https://new-pds.example']);
	});

	it('wraps invalid credential JWT claims in FailedSpaceCredentialResolutionError', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const wrongHolderKey = await P256PrivateKeyExportable.createKeypair();
		const wrongHolderDid = await wrongHolderKey.exportPublicKey('did');

		const err = await authorizeSpaceSync(SPACE, {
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
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(FailedSpaceCredentialResolutionError);
		if (err instanceof FailedSpaceCredentialResolutionError) {
			expect(err.cause).toBeInstanceOf(SpaceTokenError);
		}
	});

	it('propagates AbortError without wrapping', async () => {
		const controller = new AbortController();
		controller.abort(new DOMException('aborted', 'AbortError'));

		const err = await authorizeSpaceSync(SPACE, {
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			signal: controller.signal,
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(DOMException);
		expect(err).not.toBeInstanceOf(SpaceCredentialResolutionError);
	});

	it('isolates per-caller AbortSignals across deduplicated in-flight requests', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		let releaseFetch: (() => void) | undefined;
		let underlyingAborted = false;

		const resolver = new XrpcSpaceCredentialResolver({
			didResolver: { resolve: async (did) => makeDidDoc(did, 'https://authority.example') },
			fetch: async (input, init) => {
				init?.signal?.addEventListener('abort', () => {
					underlyingAborted = true;
				});
				const body: { credentialKey: `did:key:${string}` } = await new Request(input, init).json();
				await new Promise<void>((resolve, reject) => {
					releaseFetch = resolve;
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
				});
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: SPACE,
					keyId: body.credentialKey,
					keypair: authorityKey,
				});
				return Response.json({ credential: jwt });
			},
		});

		// aborting caller A does not abort caller B sharing the same in-flight request
		const ctrlA = new AbortController();
		const ctrlB = new AbortController();
		const reqA = resolver.resolve(SPACE, { signal: ctrlA.signal });
		const reqB = resolver.resolve(SPACE, { signal: ctrlB.signal });

		await vi.waitFor(() => {
			expect(releaseFetch).toBeDefined();
		});

		ctrlA.abort(new DOMException('caller A aborted', 'AbortError'));
		await expect(reqA).rejects.toThrow(/caller A aborted/);
		expect(underlyingAborted).toBe(false);

		releaseFetch!();
		const credB = await reqB;
		expect(credB.space).toBe(SPACE);

		// pre-aborted signal rejects even when the cache is warm
		const preAborted = new AbortController();
		preAborted.abort(new DOMException('already aborted', 'AbortError'));
		await expect(resolver.resolve(SPACE, { signal: preAborted.signal })).rejects.toThrow(/already aborted/);

		// when all waiters abort, the underlying authorizeSpaceSync request is cancelled
		resolver.evict(SPACE);
		releaseFetch = undefined;
		const ctrlC = new AbortController();
		const reqC = resolver.resolve(SPACE, { signal: ctrlC.signal });
		await vi.waitFor(() => {
			expect(releaseFetch).toBeDefined();
		});
		ctrlC.abort(new DOMException('caller C aborted', 'AbortError'));
		await expect(reqC).rejects.toThrow(/caller C aborted/);
		expect(underlyingAborted).toBe(true);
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
		const noPdsErr = await authorizeSpaceSync(SPACE, {
			didResolver: { resolve: async (did) => makeDidDoc(did) },
		}).catch((e: unknown) => e);
		expect(noPdsErr).toBeInstanceOf(FailedSpaceCredentialResolutionError);
		if (noPdsErr instanceof FailedSpaceCredentialResolutionError) {
			expect(noPdsErr.cause).toBeInstanceOf(SpaceHostResolutionError);
			if (noPdsErr.cause instanceof SpaceHostResolutionError) {
				expect(noPdsErr.cause.reason).toBe('no_pds');
			}
		}

		const unsafeErr = await authorizeSpaceSync(SPACE, {
			didResolver: { resolve: async (did) => makeDidDoc(did, 'http://authority.example') },
		}).catch((e: unknown) => e);
		expect(unsafeErr).toBeInstanceOf(FailedSpaceCredentialResolutionError);
		if (unsafeErr instanceof FailedSpaceCredentialResolutionError) {
			expect(unsafeErr.cause).toBeInstanceOf(SpaceHostResolutionError);
			if (unsafeErr.cause instanceof SpaceHostResolutionError) {
				expect(unsafeErr.cause.reason).toBe('invalid_pds');
				expect(unsafeErr.cause.message).toMatch(/expected https:/);
			}
		}

		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const loopback = new XrpcSpaceCredentialResolver({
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
		const cred = await loopback.resolve(SPACE);
		expect(cred.space).toBe(SPACE);
	});
});

describe('credentialHeaders', () => {
	const SERVICE_A: Did = 'did:web:appview-a.example.com';
	const SERVICE_B: Did = 'did:web:appview-b.example.com';

	it('creates verifiable PoP headers, caches per (credential, audience), and returns fresh shallow copies', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const authorityDidKey = await authorityKey.exportPublicKey('did');
		const holderKey = await P256PrivateKeyExportable.createKeypair();
		const holderDidKey = await holderKey.exportPublicKey('did');

		const signSpy = vi.spyOn(holderKey, 'sign');
		const token = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: holderDidKey,
			keypair: authorityKey,
		});
		const now = Date.now();
		const credential = {
			token,
			space: SPACE,
			keypair: holderKey,
			keyId: holderDidKey,
			issuedAt: now,
			expiresAt: now + 600_000,
			renewAt: now + 540_000,
		};

		const h1 = await credentialHeaders(credential, SERVICE_A);
		const h2 = await credentialHeaders(credential, SERVICE_A);
		expect(signSpy).toHaveBeenCalledTimes(1);
		expect(h1).toEqual(h2);
		expect(h1).not.toBe(h2);

		// mutating the returned record does not pollute cached headers
		h1['x-extra'] = '1';
		const h3 = await credentialHeaders(credential, SERVICE_A);
		expect(h3['x-extra']).toBeUndefined();

		// different audience signs separately
		const hb = await credentialHeaders(credential, SERVICE_B);
		expect(signSpy).toHaveBeenCalledTimes(2);
		expect(hb['atproto-space-audience']).toBe(SERVICE_B);

		const verified = await verifySpaceCredential(h3, {
			audience: SERVICE_A,
			space: SPACE,
			getSigningKey: () => parseDidKey(authorityDidKey),
		});
		expect(verified.space).toBe(SPACE);
		expect(verified.audience).toBe(SERVICE_A);
	});

	it('evicts failed signing attempts from the cache and validates audience DIDs', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const holderKey = await P256PrivateKeyExportable.createKeypair();
		const holderDidKey = await holderKey.exportPublicKey('did');
		const token = await createSpaceCredential({
			iss: AUTHORITY,
			sub: SPACE,
			keyId: holderDidKey,
			keypair: authorityKey,
		});
		const now = Date.now();
		const credential = {
			token,
			space: SPACE,
			keypair: holderKey,
			keyId: holderDidKey,
			issuedAt: now,
			expiresAt: now + 600_000,
			renewAt: now + 540_000,
		};

		await expect(credentialHeaders(credential, 'did:bad:not valid')).rejects.toThrow(TypeError);

		const origSign = holderKey.sign.bind(holderKey);
		const signSpy = vi
			.spyOn(holderKey, 'sign')
			.mockRejectedValueOnce(new Error('transient crypto failure'))
			.mockImplementationOnce(origSign);

		await expect(credentialHeaders(credential, SERVICE_A)).rejects.toThrow('transient crypto failure');
		const recovered = await credentialHeaders(credential, SERVICE_A);
		expect(recovered['atproto-space-audience']).toBe(SERVICE_A);
		expect(signSpy).toHaveBeenCalledTimes(2);
	});

	it('computes renewAt on SpaceCredential with default, custom, and half-lifetime capped leeway', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const didResolver: DidDocumentResolver = {
			resolve: async (did) => makeDidDoc(did, 'https://authority.example'),
		};

		const makeFetch = (expiresIn: number): typeof fetch => {
			return async (input, init) => {
				const body: {
					space: SpaceRef;
					credentialKey: `did:key:${string}`;
				} = await new Request(input, init).json();
				const jwt = await createSpaceCredential({
					iss: AUTHORITY,
					sub: body.space,
					keyId: body.credentialKey,
					keypair: authorityKey,
					expiresIn,
				});
				return Response.json({ credential: jwt });
			};
		};

		// 600s lifetime with default 60s leeway -> renewAt = expiresAt - 60_000
		const cDefault = await authorizeSpaceSync(SPACE, { didResolver, fetch: makeFetch(600) });
		expect(cDefault.renewAt).toBe(cDefault.expiresAt - 60_000);

		// 600s lifetime with custom 120s leeway -> renewAt = expiresAt - 120_000
		const resolver = new XrpcSpaceCredentialResolver({
			didResolver,
			leeway: 120_000,
			fetch: makeFetch(600),
		});
		const cCustom = await resolver.resolve(SPACE);
		expect(cCustom.renewAt).toBe(cCustom.expiresAt - 120_000);

		// 20s lifetime with default 60s leeway -> capped at half lifetime (10_000ms)
		const cShort = await authorizeSpaceSync(SPACE, { didResolver, fetch: makeFetch(20) });
		expect(cShort.renewAt).toBe(cShort.expiresAt - 10_000);
	});
});

describe('SpaceCredentialKeepalive', () => {
	let sharedKeypair: P256PrivateKeyExportable;
	let sharedKeyId: `did:key:${string}`;

	const ensureSharedKey = async () => {
		if (!sharedKeypair) {
			sharedKeypair = await P256PrivateKeyExportable.createKeypair();
			sharedKeyId = await sharedKeypair.exportPublicKey('did');
		}
	};

	const makeCred = (space: SpaceRef, token: string, ttlMs: number, leewayMs = 60_000): SpaceCredential => {
		const issuedAt = Date.now();
		const expiresAt = issuedAt + ttlMs;
		const effectiveLeeway = Math.min(leewayMs, Math.max(0, ttlMs / 2));
		return {
			token,
			space,
			keypair: sharedKeypair,
			keyId: sharedKeyId,
			issuedAt,
			expiresAt,
			renewAt: expiresAt - effectiveLeeway,
		};
	};

	it('renews spaces at renewAt, reports renewals, and skips redundant calls when already refreshed', async () => {
		await ensureSharedKey();
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));

		try {
			const cached = new Map<SpaceRef, SpaceCredential>();
			let mints = 0;

			const resolve = vi.fn<SpaceCredentialResolver['resolve']>(async (space, options) => {
				const existing = cached.get(space);
				if (!options?.noCache && existing !== undefined && Date.now() < existing.renewAt) {
					return existing;
				}
				const fresh = makeCred(space, `tok-${++mints}`, 600_000, 60_000);
				cached.set(space, fresh);
				return fresh;
			});

			const renewed: string[] = [];
			const keepalive = new SpaceCredentialKeepalive({
				credentialResolver: { resolve },
				spaces: [SPACE],
				onRenew: (_space, cred) => renewed.push(cred.token),
			});

			expect(keepalive.size).toBe(1);
			expect(keepalive.has(SPACE)).toBe(true);

			// initial resolve runs immediately
			await vi.advanceTimersByTimeAsync(0);
			expect(renewed).toEqual(['tok-1']);

			// before renewAt (540s), no renewal yet
			await vi.advanceTimersByTimeAsync(539_000);
			expect(renewed).toEqual(['tok-1']);

			// at renewAt (540s), renews to tok-2
			await vi.advanceTimersByTimeAsync(1_000);
			expect(renewed).toEqual(['tok-1', 'tok-2']);

			// simulate another caller refreshing the cache before the next timer fires
			await vi.advanceTimersByTimeAsync(200_000);
			const externalCred = makeCred(SPACE, 'tok-external', 600_000, 60_000);
			cached.set(SPACE, externalCred);
			const callsBefore = resolve.mock.calls.length;

			// when keepalive wakes at tok-2's renewAt, it adopts tok-external without forcing noCache
			await vi.advanceTimersByTimeAsync(340_000);
			expect(renewed).toEqual(['tok-1', 'tok-2', 'tok-external']);
			expect(resolve.mock.calls.length).toBe(callsBefore + 1);
			expect(resolve.mock.calls.at(-1)?.[1]?.noCache).toBeUndefined();

			keepalive.stop();
			expect(keepalive.size).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('forces noCache renewal if the cached token matches the previous credential on wake', async () => {
		await ensureSharedKey();
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));

		try {
			let mints = 0;
			let cached: SpaceCredential | undefined;
			const resolve = vi.fn<SpaceCredentialResolver['resolve']>(async (space, options) => {
				// simulate a resolver whose cache still considers the previous token fresh on wake
				if (!options?.noCache && cached !== undefined) {
					return cached;
				}
				cached = makeCred(space, `tok-${++mints}`, 60_000, 30_000);
				return cached;
			});

			const renewed: string[] = [];
			using keepalive = new SpaceCredentialKeepalive({
				credentialResolver: { resolve },
				spaces: [SPACE],
				onRenew: (_space, cred) => renewed.push(cred.token),
			});

			await vi.advanceTimersByTimeAsync(0);
			expect(renewed).toEqual(['tok-1']);

			await vi.advanceTimersByTimeAsync(30_000);
			expect(renewed).toEqual(['tok-1', 'tok-2']);
			expect(resolve.mock.calls.some((call) => call[1]?.noCache === true)).toBe(true);
			expect(keepalive.has(SPACE)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('bounds concurrency, stops on terminal errors, backs off on transient errors, and aborts cleanly', async () => {
		await ensureSharedKey();
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));

		try {
			const SPACE_3: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/third`;
			let inFlight = 0;
			let maxInFlight = 0;
			let transientAttempts = 0;

			const resolver: SpaceCredentialResolver = {
				resolve: vi.fn(async (space, options) => {
					inFlight++;
					maxInFlight = Math.max(maxInFlight, inFlight);
					try {
						await new Promise<void>((resolve, reject) => {
							const t = setTimeout(resolve, 10);
							options?.signal?.addEventListener(
								'abort',
								() => {
									clearTimeout(t);
									reject(options.signal?.reason ?? new Error('aborted'));
								},
								{ once: true },
							);
						});

						if (space === SPACE) {
							throw new SpaceDeletedError(space);
						}
						if (space === SPACE_2) {
							transientAttempts++;
							if (transientAttempts <= 2) {
								throw new SpaceSuspendedError(space, 'deactivated');
							}
							return makeCred(space, 'tok-recovered', 600_000, 60_000);
						}
						return makeCred(space, 'tok-3', 600_000, 60_000);
					} finally {
						inFlight--;
					}
				}),
			};

			const errors: Array<{ space: SpaceRef; err: unknown }> = [];
			const renewed: SpaceRef[] = [];
			const ac = new AbortController();

			const keepalive = new SpaceCredentialKeepalive({
				credentialResolver: resolver,
				spaces: [SPACE, SPACE_2, SPACE_3],
				concurrency: 2,
				retryDelay: 1_000,
				maxRetryDelay: 4_000,
				signal: ac.signal,
				onRenew: (space) => renewed.push(space),
				onError: (space, err) => errors.push({ space, err }),
			});

			// initial batch respects concurrency=2
			await vi.advanceTimersByTimeAsync(25);
			expect(maxInFlight).toBe(2);

			// SPACE got SpaceDeletedError -> removed automatically
			expect(keepalive.has(SPACE)).toBe(false);
			expect(keepalive.has(SPACE_2)).toBe(true);
			expect(keepalive.has(SPACE_3)).toBe(true);
			expect(renewed).toEqual([SPACE_3]);
			expect(errors).toHaveLength(2);
			expect(errors[0]?.err).toBeInstanceOf(SpaceDeletedError);
			expect(errors[1]?.err).toBeInstanceOf(SpaceSuspendedError);

			// SPACE_2 retries after 1_000ms (attempt 2 fails), then 2_000ms (attempt 3 succeeds)
			await vi.advanceTimersByTimeAsync(1_020);
			expect(transientAttempts).toBe(2);
			expect(errors).toHaveLength(3);

			await vi.advanceTimersByTimeAsync(2_020);
			expect(transientAttempts).toBe(3);
			expect(renewed).toEqual([SPACE_3, SPACE_2]);

			// abort stops keepalive and clears tracked spaces without reporting errors
			const errorsBeforeAbort = errors.length;
			ac.abort();
			expect(keepalive.size).toBe(0);
			await vi.advanceTimersByTimeAsync(600_000);
			expect(errors).toHaveLength(errorsBeforeAbort);
		} finally {
			vi.useRealTimers();
		}
	});

	it('validates options and handles pre-aborted signals and delete()', async () => {
		await ensureSharedKey();
		const resolve = vi.fn<SpaceCredentialResolver['resolve']>(async (space) =>
			makeCred(space, 'tok', 600_000),
		);
		const resolver: SpaceCredentialResolver = { resolve };

		expect(() => new SpaceCredentialKeepalive({ credentialResolver: resolver, concurrency: 0 })).toThrow(
			RangeError,
		);
		expect(() => new SpaceCredentialKeepalive({ credentialResolver: resolver, retryDelay: 0 })).toThrow(
			RangeError,
		);
		expect(() => new SpaceCredentialKeepalive({ credentialResolver: resolver, maxRetryDelay: 0 })).toThrow(
			RangeError,
		);
		expect(
			() =>
				new SpaceCredentialKeepalive({
					credentialResolver: resolver,
					// @ts-expect-error testing invalid space ref
					spaces: ['not-a-space'],
				}),
		).toThrow(TypeError);

		const aborted = AbortSignal.abort();
		const preAborted = new SpaceCredentialKeepalive({
			credentialResolver: resolver,
			spaces: [SPACE],
			signal: aborted,
		});
		expect(preAborted.size).toBe(0);
		expect(resolve).not.toHaveBeenCalled();

		const live = new SpaceCredentialKeepalive({ credentialResolver: resolver });
		// @ts-expect-error testing invalid space ref
		expect(() => live.add('not-a-space')).toThrow(TypeError);
		live.add(SPACE);
		expect(live.delete(SPACE)).toBe(true);
		expect(live.delete(SPACE)).toBe(false);
		live.stop();
	});
});
