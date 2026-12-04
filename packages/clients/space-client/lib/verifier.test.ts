import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import type { DidDocument } from '@atcute/identity';
import type { Did, SpaceRef } from '@atcute/lexicons/syntax';
import { createSpaceCredential } from '@atcute/space/token';

import { describe, expect, it, vi } from 'vitest';

import { credentialHeaders } from './credentials.ts';
import { SpaceCredentialVerifier } from './verifier.ts';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const toBase58Btc = (bytes: Uint8Array): string => {
	let n = 0n;
	for (const b of bytes) {
		n = (n << 8n) | BigInt(b);
	}
	let out = '';
	while (n > 0n) {
		out = B58[Number(n % 58n)]! + out;
		n /= 58n;
	}
	for (const b of bytes) {
		if (b !== 0) {
			break;
		}
		out = '1' + out;
	}
	return out;
};

const AUTHORITY: Did = 'did:example:authority';
const SERVICE: Did = 'did:web:api.example.com';
const OTHER_SERVICE: Did = 'did:web:other.example.com';
const SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/general`;
const OTHER_SPACE: SpaceRef = `at:space/${AUTHORITY}/com.example.forum/random`;

const makeDidDoc = async (
	did: Did,
	keypair?: Secp256k1PrivateKeyExportable | P256PrivateKeyExportable,
	format: 'Multikey' | 'legacy' = 'Multikey',
): Promise<DidDocument> => {
	if (!keypair) {
		return { id: did };
	}

	if (format === 'Multikey') {
		const multikey = await keypair.exportPublicKey('multikey');
		return {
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
	}

	const raw = await keypair.exportPublicKey('raw');
	const type =
		keypair.type === 'p256' ? 'EcdsaSecp256r1VerificationKey2019' : 'EcdsaSecp256k1VerificationKey2019';
	return {
		id: did,
		verificationMethod: [
			{
				id: '#atproto',
				type,
				controller: did,
				publicKeyMultibase: `z${toBase58Btc(raw)}`,
			},
		],
	};
};

const makeSignedHeaders = async (
	authorityKey: Secp256k1PrivateKeyExportable | P256PrivateKeyExportable,
	options?: { space?: SpaceRef; audience?: Did },
) => {
	const holderKey = await P256PrivateKeyExportable.createKeypair();
	const holderDidKey = await holderKey.exportPublicKey('did');
	const space = options?.space ?? SPACE;
	const audience = options?.audience ?? SERVICE;

	const token = await createSpaceCredential({
		iss: AUTHORITY,
		sub: space,
		keyId: holderDidKey,
		keypair: authorityKey,
	});
	const now = Date.now();
	const headers = await credentialHeaders(
		{
			token,
			space,
			keypair: holderKey,
			keyId: holderDidKey,
			issuedAt: now,
			expiresAt: now + 600_000,
			renewAt: now + 540_000,
		},
		audience,
	);
	return { headers, holderDidKey };
};

describe('SpaceCredentialVerifier', () => {
	it('verifies requests signed by Multikey and legacy 2019 #atproto verification methods', async () => {
		for (const keypair of [
			await Secp256k1PrivateKeyExportable.createKeypair(),
			await P256PrivateKeyExportable.createKeypair(),
		]) {
			for (const format of ['Multikey', 'legacy'] as const) {
				const doc = await makeDidDoc(AUTHORITY, keypair, format);
				const verifier = new SpaceCredentialVerifier({
					audience: SERVICE,
					didResolver: { resolve: async () => doc },
				});
				const { headers, holderDidKey } = await makeSignedHeaders(keypair);

				const result = await verifier.verify(new Headers(headers), { space: SPACE });
				expect(result).toMatchObject({
					ok: true,
					value: {
						space: SPACE,
						authority: AUTHORITY,
						audience: SERVICE,
						keyId: holderDidKey,
					},
				});
			}
		}
	});

	it('retries with noCache on authority key rotation (including across curves)', async () => {
		const oldKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const newKey = await P256PrivateKeyExportable.createKeypair();
		const oldDoc = await makeDidDoc(AUTHORITY, oldKey);
		const newDoc = await makeDidDoc(AUTHORITY, newKey);

		const resolve = vi.fn(async (_did: Did, opts?: { noCache?: boolean }) =>
			opts?.noCache ? newDoc : oldDoc,
		);
		const verifier = new SpaceCredentialVerifier({
			audience: SERVICE,
			didResolver: { resolve },
		});
		const { headers } = await makeSignedHeaders(newKey);

		const result = await verifier.verify(headers, { space: SPACE });
		expect(result.ok).toBe(true);
		expect(resolve).toHaveBeenCalledTimes(2);
		expect(resolve).toHaveBeenNthCalledWith(1, AUTHORITY, expect.objectContaining({ noCache: false }));
		expect(resolve).toHaveBeenNthCalledWith(2, AUTHORITY, expect.objectContaining({ noCache: true }));
	});

	it('retries once uncached when #atproto key is missing, then returns BadJwtIss', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const emptyDoc = await makeDidDoc(AUTHORITY);
		const validDoc = await makeDidDoc(AUTHORITY, authorityKey);
		const { headers } = await makeSignedHeaders(authorityKey);

		// recovers when fresh doc has the key
		{
			const resolve = vi.fn(async (_did: Did, opts?: { noCache?: boolean }) =>
				opts?.noCache ? validDoc : emptyDoc,
			);
			const verifier = new SpaceCredentialVerifier({
				audience: SERVICE,
				didResolver: { resolve },
			});
			const result = await verifier.verify(headers, { space: SPACE });
			expect(result.ok).toBe(true);
			expect(resolve).toHaveBeenCalledTimes(2);
		}

		// fails with BadJwtIss when still missing
		{
			const resolve = vi.fn(async () => emptyDoc);
			const verifier = new SpaceCredentialVerifier({
				audience: SERVICE,
				didResolver: { resolve },
			});
			const result = await verifier.verify(headers, { space: SPACE });
			expect(result).toMatchObject({ ok: false, error: 'BadJwtIss' });
			expect(resolve).toHaveBeenCalledTimes(2);
		}

		// fails with BadJwtIss when #atproto material is malformed
		{
			const malformedDoc: DidDocument = {
				id: AUTHORITY,
				verificationMethod: [
					{
						id: `${AUTHORITY}#atproto`,
						type: 'Multikey',
						controller: AUTHORITY,
						publicKeyMultibase: 'not-valid-multibase',
					},
				],
			};
			const verifier = new SpaceCredentialVerifier({
				audience: SERVICE,
				didResolver: { resolve: async () => malformedDoc },
			});
			const result = await verifier.verify(headers, { space: SPACE });
			expect(result).toMatchObject({ ok: false, error: 'BadJwtIss' });
		}

		// does not perform a second uncached lookup if the first call already refreshed on a missing key
		{
			const otherKey = await Secp256k1PrivateKeyExportable.createKeypair();
			const otherDoc = await makeDidDoc(AUTHORITY, otherKey);
			const resolve = vi.fn(async (_did: Did, opts?: { noCache?: boolean }) =>
				opts?.noCache ? otherDoc : emptyDoc,
			);
			const verifier = new SpaceCredentialVerifier({
				audience: SERVICE,
				didResolver: { resolve },
			});
			const result = await verifier.verify(headers, { space: SPACE });
			expect(result).toMatchObject({ ok: false, error: 'BadJwtSignature' });
			expect(resolve).toHaveBeenCalledTimes(2);
		}
	});

	it('returns DidResolutionFailed on resolver errors and timeouts instead of throwing', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const { headers } = await makeSignedHeaders(authorityKey);

		// resolver throws
		{
			const verifier = new SpaceCredentialVerifier({
				audience: SERVICE,
				didResolver: {
					resolve: async () => {
						throw new Error('plc unreachable');
					},
				},
			});
			const result = await verifier.verify(headers, { space: SPACE });
			expect(result).toMatchObject({ ok: false, error: 'DidResolutionFailed' });
		}

		// resolver times out
		{
			const verifier = new SpaceCredentialVerifier({
				audience: SERVICE,
				didResolveTimeout: 20,
				didResolver: {
					resolve: (_did, opts) =>
						new Promise((_resolve, reject) => {
							opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true });
						}),
				},
			});
			const result = await verifier.verify(headers, { space: SPACE });
			expect(result).toMatchObject({ ok: false, error: 'DidResolutionFailed' });
		}
	});

	it('throws when the caller aborts via signal', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const { headers } = await makeSignedHeaders(authorityKey);

		const verifier = new SpaceCredentialVerifier({
			audience: SERVICE,
			didResolveTimeout: null,
			didResolver: {
				resolve: (_did, opts) =>
					new Promise((_resolve, reject) => {
						opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true });
					}),
			},
		});

		// pre-aborted signal
		const preAborted = new AbortController();
		preAborted.abort(new Error('already cancelled'));
		await expect(verifier.verify(headers, { signal: preAborted.signal })).rejects.toThrow(
			'already cancelled',
		);

		// aborted during local PoP verification before DID resolution starts
		const duringPop = new AbortController();
		const duringPopPromise = verifier.verify(headers, { signal: duringPop.signal });
		queueMicrotask(() => duringPop.abort(new Error('cancelled during pop')));
		await expect(duringPopPromise).rejects.toThrow('cancelled during pop');

		// mid-resolution abort
		let resolveEntered!: () => void;
		const entered = new Promise<void>((r) => {
			resolveEntered = r;
		});
		const midFlightVerifier = new SpaceCredentialVerifier({
			audience: SERVICE,
			didResolveTimeout: null,
			didResolver: {
				resolve: (_did, opts) => {
					resolveEntered();
					return new Promise((_resolve, reject) => {
						opts?.signal?.addEventListener('abort', () => reject(opts.signal?.reason), { once: true });
					});
				},
			},
		});
		const controller = new AbortController();
		const promise = midFlightVerifier.verify(headers, { signal: controller.signal });
		await entered;
		controller.abort(new Error('request closed'));
		await expect(promise).rejects.toThrow('request closed');
	});

	it('supports per-call audience overrides and rejects mismatched audience/space without resolving DIDs', async () => {
		const authorityKey = await Secp256k1PrivateKeyExportable.createKeypair();
		const doc = await makeDidDoc(AUTHORITY, authorityKey);
		const resolve = vi.fn(async () => doc);

		const { headers } = await makeSignedHeaders(authorityKey, { audience: OTHER_SERVICE });

		const openVerifier = new SpaceCredentialVerifier({
			audience: null,
			didResolver: { resolve },
		});

		// fails locally when overridden audience does not match
		expect(await openVerifier.verify(headers, { audience: SERVICE })).toMatchObject({
			ok: false,
			error: 'BadSpaceAudience',
		});
		// fails locally when space does not match
		expect(await openVerifier.verify(headers, { space: OTHER_SPACE })).toMatchObject({
			ok: false,
			error: 'InvalidCredential',
		});
		expect(resolve).not.toHaveBeenCalled();

		// succeeds when overridden audience matches
		expect(await openVerifier.verify(headers, { audience: OTHER_SERVICE, space: SPACE })).toMatchObject({
			ok: true,
			value: { audience: OTHER_SERVICE, space: SPACE },
		});
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it('validates constructor and call options', async () => {
		const didResolver = { resolve: vi.fn() };

		expect(() => new SpaceCredentialVerifier({ audience: 'did:bad:not valid', didResolver })).toThrow(
			TypeError,
		);
		expect(
			() => new SpaceCredentialVerifier({ audience: SERVICE, didResolveTimeout: 0, didResolver }),
		).toThrow(RangeError);
		expect(
			() => new SpaceCredentialVerifier({ audience: SERVICE, didResolveTimeout: Number.NaN, didResolver }),
		).toThrow(RangeError);

		const verifier = new SpaceCredentialVerifier({ audience: SERVICE, didResolver });
		await expect(verifier.verify({}, { audience: 'did:bad:not valid' })).rejects.toThrow(TypeError);
		await expect(
			verifier.verify({}, { space: 'at:space/did:bad:not valid/com.example.a/bad space' }),
		).rejects.toThrow(TypeError);
	});
});
