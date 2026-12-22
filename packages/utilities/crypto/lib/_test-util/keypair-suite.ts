import { fromBase16, fromBase64, fromBase64Url, toBase16 } from '@atcute/multibase';
import { toSha256 } from '@atcute/uint8array';

import { p256 } from '@noble/curves/nist.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';

import { parseDidKey, parsePrivateMultikey, parsePublicMultikey } from '../multibase.ts';
import type { PrivateKey, PrivateKeyExportable, PublicKey, VerifyOptions } from '../types.ts';

/** key classes exported by a keypair backend */
export interface KeypairBackend {
	PublicKey: { importRaw(publicKey: Uint8Array): Promise<PublicKey> };
	PrivateKey: { importRaw(privateKey: Uint8Array, publicKey?: Uint8Array): Promise<PrivateKey> };
	PrivateKeyExportable: {
		createKeypair(): Promise<PrivateKeyExportable>;
		importRaw(privateKey: Uint8Array, publicKey?: Uint8Array): Promise<PrivateKeyExportable>;
	};
}

interface SignatureVector {
	did: string;
	message: string;
	sig: string;
}

interface CurveVectors {
	noble: typeof p256;
	jwtAlg: string;
	/** curve order, in base16 */
	order: string;
	jwk: JsonWebKey & { d: string };
	/** private scalar in base16, and the expected export */
	publicExports: Record<'multikey' | 'rawHex', [secret: string, expected: string]>;
	/** private scalar in base16, and the expected did:key */
	didKeys: [secret: string, did: string][];
	signatures: {
		lowS: SignatureVector;
		highS: SignatureVector;
		der: SignatureVector[];
	};
}

const CURVES: Record<'p256' | 'secp256k1', CurveVectors> = {
	p256: {
		noble: p256,
		jwtAlg: 'ES256',
		order: 'ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551',
		jwk: {
			ext: true,
			crv: 'P-256',
			kty: 'EC',
			x: 'mxjzkh8DQT-08wXHzNI1DJxhoq1JHyada1TRFY2Axx8',
			y: 'QjXoWjORY7B5whibAmh2DunhbKDeOxOnWygGtiTzdzA',
			d: 'rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU',
		},
		publicExports: {
			multikey: [
				'33975e083c1b026456dea2fdc2ceaf7d98d279d63a5e68d8c45028850c4b47d9',
				'zDnaep6ZR8mk6b78W8wwawTwANTmRabwCRoEbSuUsw6AHUsYB',
			],
			rawHex: [
				'4372c2bcc90b2a1e241ebe82384a4c8b05d379ae7275fef8f231557054af7d9d',
				'039474b445c1fa58cfa29018f0fc12a2e766a7caf2d22753d2e064764565c7f27e',
			],
		},
		// from https://github.com/bluesky-social/atproto-interop-tests, crypto/
		didKeys: [
			[
				'82ebbd63ebbd9ff60141a69bd4c9be282f2415e8eafa9d42c0ed396daccca979',
				'did:key:zDnaeTiq1PdzvZXUaMdezchcMJQpBdH2VN4pgrrEhMCCbmwSb',
			],
			// not from the interop tests
			[
				'6f6bc35e4f69f4a87b7fdbb4c6d8b8463c78fad4f6f2ae1760f99f23ba71cc07',
				'did:key:zDnaevURQesjPkE2ACUx9kwopEeKVMK2zjP7A5HacsZMmCxcB',
			],
		],
		signatures: {
			lowS: {
				did: 'did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo',
				message: 'oWVoZWxsb2V3b3JsZA',
				sig: '2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoJWExHptCfduPleDbG3rko3YZnn9Lw0IjpixVmexJDegg',
			},
			highS: {
				did: 'did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo',
				message: 'oWVoZWxsb2V3b3JsZA',
				sig: '2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoKp7O4VS9giSAah8k5IUbXIW00SuOrjfEqQ9HEkN9JGzw',
			},
			der: [
				{
					did: 'did:key:zDnaeT6hL2RnTdUhAPLij1QBkhYZnmuKyM7puQLW1tkF4Zkt8',
					message: 'oWVoZWxsb2V3b3JsZA',
					sig: 'MEQCIFxYelWJ9lNcAVt+jK0y/T+DC/X4ohFZ+m8f9SEItkY1AiACX7eXz5sgtaRrz/SdPR8kprnbHMQVde0T2R8yOTBweA',
				},
			],
		},
	},
	secp256k1: {
		noble: secp256k1,
		jwtAlg: 'ES256K',
		order: 'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
		jwk: {
			alg: 'ES256K',
			crv: 'secp256k1',
			kty: 'EC',
			x: 'tvRSr4mycnI5LCglVx1Vbtc5LoLXjpjbVDYN43b2Bq0',
			y: '8U44reoLXDXrtVKkxILGvcSFvf2Xryaq6CjqBjY1jNc',
			d: 'eSSQio9cugt0MFLdy9af2tl7m1EoMO74R0SAx7v5pRc',
		},
		publicExports: {
			multikey: [
				'52ea0e9b0970a1b3f3709a109cc848b9fc72410a05aa5916e9bbd77f8a75b30b',
				'zQ3sheGhU9bT91u43Mkov7Qwv7jLNBeTbTCWiPQa8J6qfrKQ1',
			],
			rawHex: [
				'98b14e6aa920589d8f9bcc8e3dac8b9a90247a180ec7d5ce10ed058fff3f6485',
				'03504094e4cf1edaf47c38c14470cf37cafb4a12456e718c89bc3cc3720a9f7e70',
			],
		},
		// from https://github.com/bluesky-social/atproto-interop-tests, crypto/
		didKeys: [
			[
				'9085d2bef69286a6cbb51623c8fa258629945cd55ca705cc4e66700396894e0c',
				'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme',
			],
			[
				'f0f4df55a2b3ff13051ea814a8f24ad00f2e469af73c363ac7e9fb999a9072ed',
				'did:key:zQ3shtxV1FrJfhqE1dvxYRcCknWNjHc3c5X1y3ZSoPDi2aur2',
			],
			[
				'6b0b91287ae3348f8c2f2552d766f30e3604867e34adc37ccbb74a8e6b893e02',
				'did:key:zQ3shZc2QzApp2oymGvQbzP8eKheVshBHbU4ZYjeXqwSKEn6N',
			],
			[
				'c0a6a7c560d37d7ba81ecee9543721ff48fea3e0fb827d42c1868226540fac15',
				'did:key:zQ3shadCps5JLAHcZiuX5YUtWHHL8ysBJqFLWvjZDKAWUBGzy',
			],
			[
				'175a232d440be1e0788f25488a73d9416c04b6f924bea6354bf05dd2f1a75133',
				'did:key:zQ3shptjE6JwdkeKN4fcpnYQY3m9Cet3NiHdAfpvSUZBFoKBj',
			],
			// not from the interop tests
			[
				'967c83340957f749945d0681633edfbb470cdbfc921ba7fdb15207e76c2fb2e9',
				'did:key:zQ3shd5jcqV5FA2nB2rzFNjwkNajyjMVJcG4AhRW8d7AtpBC4',
			],
		],
		signatures: {
			lowS: {
				did: 'did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc',
				message: 'oWVoZWxsb2V3b3JsZA',
				sig: '5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdUn/FEznOndsz/qgiYb89zwxYCbB71f7yQK5Lr7NasfoA',
			},
			highS: {
				did: 'did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc',
				message: 'oWVoZWxsb2V3b3JsZA',
				sig: '5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdXYA67MYxYiTMAVfdnkDCMN9S5B3vHosRe07aORmoshoQ',
			},
			der: [
				{
					did: 'did:key:zQ3shnriYMXc8wvkbJqfNWh5GXn2bVAeqTC92YuNbek4npqGF',
					message: 'oWVoZWxsb2V3b3JsZA',
					sig: 'MEUCIQCWumUqJqOCqInXF7AzhIRg2MhwRz2rWZcOEsOjPmNItgIgXJH7RnqfYY6M0eg33wU0sFYDlprwdOcpRn78Sz5ePgk',
				},
				// crafted to be exactly 64 bytes long, the length of a compact signature
				{
					did: 'did:key:zQ3shWScmW4msQ7wxwgX4P2nvocGtfxwfxQGSLw7kSCoVMRq9',
					message: 'V3pYaEhvTGlrVkJhMGdOZw',
					sig: 'MD4CHRwVbupYdWlkNoZkAalJj4m2aRaFCvuKf+vjXh6kAh0RiqzBBCJsol9VNOVX6GcbSHj/sNAixbnlVOqK0w',
				},
			],
		},
	},
};

const DATA = Uint8Array.from([152, 84, 29, 213, 69, 13, 230, 62, 38, 206, 124, 121, 187, 144, 24, 149]);

const addToScalar = (hex: string, delta: bigint): Uint8Array<ArrayBuffer> => {
	return fromBase16((BigInt(`0x${hex}`) + delta).toString(16).padStart(64, '0'));
};

const verifyVector = async (
	{ PublicKey }: KeypairBackend,
	{ did, message, sig }: SignatureVector,
	options?: VerifyOptions,
): Promise<boolean> => {
	const key = await PublicKey.importRaw(parseDidKey(did).publicKeyBytes);
	return await key.verify(fromBase64(sig), fromBase64(message), options);
};

/**
 * registers the tests every keypair backend must pass, checked against `@noble/curves` as an independent
 * implementation.
 *
 * @param type curve implemented by the backend
 * @param backend key classes to test
 */
export const testKeypairBackend = (type: keyof typeof CURVES, backend: KeypairBackend): void => {
	const { PublicKey, PrivateKey, PrivateKeyExportable } = backend;
	const { noble, order, jwtAlg, jwk, publicExports, didKeys, signatures } = CURVES[type];

	const createRawKeypair = () => {
		const secret = noble.utils.randomSecretKey();

		return {
			secret,
			compressed: noble.getPublicKey(secret, true),
			uncompressed: noble.getPublicKey(secret, false),
		};
	};

	const { d, ...publicJwk } = jwk;

	describe('createKeypair()', () => {
		it('creates a keypair which survives a round-trip through its raw form', async () => {
			const keypair = await PrivateKeyExportable.createKeypair();
			const secret = await keypair.exportPrivateKey('raw');

			expect(keypair).toMatchObject({ type, jwtAlg });
			expect(noble.utils.isValidSecretKey(secret)).toBe(true);
			expect(await keypair.exportPublicKey('raw')).toEqual(noble.getPublicKey(secret));

			const reimported = await PrivateKeyExportable.importRaw(secret);
			expect(await reimported.exportPrivateKey('raw')).toEqual(secret);
		});
	});

	describe('PublicKey.importRaw()', () => {
		it('normalizes compressed and uncompressed points to the same key', async () => {
			const { compressed, uncompressed } = createRawKeypair();

			for (const bytes of [compressed, uncompressed]) {
				const key = await PublicKey.importRaw(bytes);
				const raw = await key.exportPublicKey('raw');

				expect(raw).toEqual(compressed);
				// must not expose a larger backing buffer
				expect(raw.buffer.byteLength).toBe(33);

				expect(await key.exportPublicKey('rawHex')).toBe(toBase16(compressed));
				expect(parseDidKey(await key.exportPublicKey('did'))).toMatchObject({
					type,
					publicKeyBytes: compressed,
				});
				expect(parsePublicMultikey(await key.exportPublicKey('multikey'))).toMatchObject({
					type,
					publicKeyBytes: compressed,
				});
				expect(await key.exportPublicKey('jwk')).toMatchObject({
					x: expect.toSatisfy(
						(x: string) => toBase16(fromBase64Url(x)) === toBase16(uncompressed.subarray(1, 33)),
					),
					y: expect.toSatisfy(
						(y: string) => toBase16(fromBase64Url(y)) === toBase16(uncompressed.subarray(33)),
					),
				});
			}
		});

		it('rejects malformed points', async () => {
			const { uncompressed } = createRawKeypair();

			// keeps the parity bit intact, so only a full curve check catches it
			const offCurve = uncompressed.slice();
			offCurve[64]! ^= 0x02;

			const hybrid = uncompressed.slice();
			hybrid[0] = 0x06 + (hybrid[64]! & 1);

			await expect(PublicKey.importRaw(new Uint8Array([1, 2, 3])), 'garbage').rejects.toThrow();
			await expect(PublicKey.importRaw(offCurve), 'off-curve').rejects.toThrow();
			await expect(PublicKey.importRaw(hybrid), 'hybrid').rejects.toThrow();
		});
	});

	describe.each([
		['PrivateKey', PrivateKey],
		['PrivateKeyExportable', PrivateKeyExportable],
	])('%s.importRaw()', (_name, Key) => {
		it('derives the public key when omitted, and accepts either point form when given', async () => {
			const { secret, compressed, uncompressed } = createRawKeypair();

			for (const publicKey of [undefined, compressed, uncompressed]) {
				const keypair = await Key.importRaw(secret, publicKey);
				expect(await keypair.exportPublicKey('raw')).toEqual(compressed);
			}
		});

		it('rejects public keys that do not belong to the private key', async () => {
			const { secret, uncompressed } = createRawKeypair();
			const other = createRawKeypair();

			await expect(Key.importRaw(secret, other.compressed)).rejects.toThrow(TypeError);
			await expect(Key.importRaw(secret, other.uncompressed)).rejects.toThrow(TypeError);

			// same X and Y parity as the real public key
			const offCurve = uncompressed.slice();
			offCurve[64]! ^= 0x02;
			await expect(Key.importRaw(secret, offCurve)).rejects.toThrow();
		});

		it.each([
			['too short', new Uint8Array(31).fill(1)],
			['too long', new Uint8Array(33).fill(1)],
			['zero', new Uint8Array(32)],
			['equal to the curve order', fromBase16(order)],
			['above the curve order', new Uint8Array(32).fill(0xff)],
		])('rejects a scalar that is %s', async (_name, scalar) => {
			await expect(Key.importRaw(scalar)).rejects.toThrow();
		});

		it.each([
			['1', addToScalar('0', 1n)],
			['n - 1', addToScalar(order, -1n)],
		])('accepts the boundary scalar %s', async (_name, scalar) => {
			const keypair = await Key.importRaw(scalar);
			expect(await keypair.exportPublicKey('raw')).toEqual(noble.getPublicKey(scalar));
		});
	});

	describe('exportPublicKey()', () => {
		it.each(['multikey', 'rawHex'] as const)('exports a known key to %s', async (format) => {
			const [secret, expected] = publicExports[format];
			const keypair = await PrivateKey.importRaw(fromBase16(secret));

			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- overloads don't accept a union
			expect(await keypair.exportPublicKey(format as 'multikey')).toBe(expected);
		});

		it('exports a known key to jwk', async () => {
			const keypair = await PrivateKey.importRaw(fromBase64Url(d));

			expect(await keypair.exportPublicKey('jwk')).toEqual({ ...publicJwk, key_ops: ['verify'] });
		});

		it.each(didKeys)('exports the did:key for %s', async (secret, did) => {
			const keypair = await PrivateKey.importRaw(fromBase16(secret));

			expect(await keypair.exportPublicKey('did')).toBe(did);
		});
	});

	describe('exportPrivateKey()', () => {
		it('exports to every format', async () => {
			const secret = fromBase64Url(d);
			const keypair = await PrivateKeyExportable.importRaw(secret);
			const raw = await keypair.exportPrivateKey('raw');

			expect(raw).toEqual(secret);
			// must not expose a larger backing buffer
			expect(raw.buffer.byteLength).toBe(32);

			expect(await keypair.exportPrivateKey('rawHex')).toBe(toBase16(secret));
			expect(await keypair.exportPrivateKey('jwk')).toEqual({ ...jwk, key_ops: ['sign'] });
			expect(parsePrivateMultikey(await keypair.exportPrivateKey('multikey'))).toEqual({
				type,
				privateKeyBytes: secret,
			});
		});

		it('retains leading zeroes in the scalar', async () => {
			const scalar = addToScalar('0', 1n);
			const keypair = await PrivateKeyExportable.importRaw(scalar);

			expect(await keypair.exportPrivateKey('raw')).toEqual(scalar);
		});
	});

	it('does not alias buffers passed in or handed out', async () => {
		const { secret, compressed } = createRawKeypair();
		const secretCopy = secret.slice();
		const compressedCopy = compressed.slice();

		const keypair = await PrivateKeyExportable.importRaw(secret, compressed);
		const publicKey = await PublicKey.importRaw(compressed);

		secret.fill(0);
		compressed.fill(0);
		(await keypair.exportPrivateKey('raw')).fill(0);
		(await keypair.exportPublicKey('raw')).fill(0);
		(await publicKey.exportPublicKey('raw')).fill(0);

		expect(await keypair.exportPrivateKey('raw')).toEqual(secretCopy);
		expect(await keypair.exportPublicKey('raw')).toEqual(compressedCopy);
		expect(await publicKey.exportPublicKey('raw')).toEqual(compressedCopy);
		expect(await publicKey.verify(await keypair.sign(DATA), DATA)).toBe(true);
	});

	describe('sign()', () => {
		it('produces compact low-S signatures', async () => {
			const { secret, compressed } = createRawKeypair();
			const keypair = await PrivateKey.importRaw(secret);

			// S is high half of the time before normalization, so one signature isn't enough to tell
			for (let i = 0; i < 16; i++) {
				const data = Uint8Array.of(...DATA, i);
				const sig = await keypair.sign(data);

				expect(sig).toHaveLength(64);
				expect(await keypair.verify(sig, data)).toBe(true);
				expect(
					noble.verify(sig, await toSha256(data), compressed, {
						prehash: false,
						format: 'compact',
						lowS: true,
					}),
				).toBe(true);
			}
		});
	});

	describe('verify()', () => {
		it('accepts signatures made by another implementation', async () => {
			const { secret, compressed } = createRawKeypair();
			const key = await PublicKey.importRaw(compressed);
			const sig = noble.sign(await toSha256(DATA), secret, { prehash: false, lowS: true });

			expect(await key.verify(sig, DATA)).toBe(true);
		});

		it('rejects signatures over other data or by another key', async () => {
			const keypair = await PrivateKey.importRaw(createRawKeypair().secret);
			const other = await PrivateKey.importRaw(createRawKeypair().secret);
			const sig = await keypair.sign(DATA);

			expect(await keypair.verify(sig, DATA.subarray(1))).toBe(false);
			expect(await other.verify(sig, DATA)).toBe(false);
		});

		it('accepts high-S signatures only when malleable signatures are allowed', async () => {
			expect(await verifyVector(backend, signatures.lowS)).toBe(true);
			expect(await verifyVector(backend, signatures.highS)).toBe(false);
			expect(await verifyVector(backend, signatures.highS, { allowMalleableSig: true })).toBe(true);
		});

		it.each(signatures.der)('rejects the DER-encoded signature $sig', async (vector) => {
			expect(await verifyVector(backend, vector)).toBe(false);
			expect(await verifyVector(backend, vector, { allowMalleableSig: true })).toBe(false);
		});

		it('rejects signatures that are not 64 bytes', async () => {
			const key = await PublicKey.importRaw(createRawKeypair().compressed);

			for (const length of [0, 63, 65]) {
				expect(await key.verify(new Uint8Array(length), DATA)).toBe(false);
				expect(await key.verify(new Uint8Array(length), DATA, { allowMalleableSig: true })).toBe(false);
			}
		});
	});
};
