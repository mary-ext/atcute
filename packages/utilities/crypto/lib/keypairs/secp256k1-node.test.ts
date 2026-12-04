import { fromBase16, fromBase64 } from '@atcute/multibase';
import { toSha256 } from '@atcute/uint8array';

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';

import { parseDidKey } from '../multibase.ts';

import { Secp256k1PrivateKey, Secp256k1PrivateKeyExportable, Secp256k1PublicKey } from './secp256k1-node.ts';

it('creates a valid keypair', async () => {
	const keypair = await Secp256k1PrivateKeyExportable.createKeypair();

	const [privateKeyBytes, publicKeyBytes] = await Promise.all([
		keypair.exportPrivateKey('raw'),
		keypair.exportPublicKey('raw'),
	]);

	expect(secp256k1.utils.isValidSecretKey(privateKeyBytes)).toBe(true);
	expect(publicKeyBytes).toEqual(secp256k1.getPublicKey(privateKeyBytes));
});

it('produces valid signatures', async () => {
	const privateKeyBytes = secp256k1.utils.randomSecretKey();
	const publicKeyBytes = secp256k1.getPublicKey(privateKeyBytes);

	const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

	const data = Uint8Array.from([152, 84, 29, 213, 69, 13, 230, 62, 38, 206, 124, 121, 187, 144, 24, 149]);

	const hash = await toSha256(data);
	const sig = await keypair.sign(data);

	await expect(keypair.verify(sig, data)).resolves.toBe(true);

	expect(secp256k1.verify(sig, hash, publicKeyBytes, { prehash: false, format: 'compact', lowS: true })).toBe(
		true,
	);
	expect(secp256k1.verify(sig, hash, publicKeyBytes, { prehash: false, format: 'der' })).toBe(false);
});

it('rejects signatures that are not 64 bytes', async () => {
	const privateKeyBytes = secp256k1.utils.randomSecretKey();
	const publicKeyBytes = secp256k1.getPublicKey(privateKeyBytes);
	const key = await Secp256k1PublicKey.importRaw(publicKeyBytes);

	const data = Uint8Array.from([190, 1, 153, 17, 7, 119, 192, 24]);

	for (const sig of [new Uint8Array(0), new Uint8Array(63), new Uint8Array(65)]) {
		await expect(key.verify(sig, data)).resolves.toBe(false);
		await expect(key.verify(sig, data, { allowMalleableSig: true })).resolves.toBe(false);
	}
});

it('verifies valid signatures', async () => {
	const privateKeyBytes = secp256k1.utils.randomSecretKey();
	const publicKeyBytes = secp256k1.getPublicKey(privateKeyBytes);

	const keypair = await Secp256k1PublicKey.importRaw(publicKeyBytes);

	const data = Uint8Array.from([190, 1, 153, 17, 7, 119, 192, 24, 126, 222, 91, 27, 245, 223, 150, 162]);

	const hash = await toSha256(data);
	const sig = secp256k1.sign(hash, privateKeyBytes, { prehash: false, lowS: true });

	await expect(keypair.verify(sig, data)).resolves.toBe(true);
});

describe('.importRaw()', () => {
	it('imports public keys', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();
		const compressed = secp256k1.getPublicKey(privateKeyBytes, true);
		const uncompressed = secp256k1.getPublicKey(privateKeyBytes, false);

		const fromCompressed = await Secp256k1PublicKey.importRaw(compressed);
		const fromUncompressed = await Secp256k1PublicKey.importRaw(uncompressed);

		expect(fromCompressed).toBeInstanceOf(Secp256k1PublicKey);
		expect(fromUncompressed).toBeInstanceOf(Secp256k1PublicKey);
		await expect(fromCompressed.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(fromUncompressed.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(fromUncompressed.exportPublicKey('did')).resolves.toBe(
			await fromCompressed.exportPublicKey('did'),
		);
		await expect(fromUncompressed.exportPublicKey('multikey')).resolves.toBe(
			await fromCompressed.exportPublicKey('multikey'),
		);
		await expect(fromUncompressed.exportPublicKey('rawHex')).resolves.toBe(
			await fromCompressed.exportPublicKey('rawHex'),
		);
		await expect(fromUncompressed.exportPublicKey('jwk')).resolves.toEqual(
			await fromCompressed.exportPublicKey('jwk'),
		);
	});

	it('throws on invalid public key bytes', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();
		const uncompressed = secp256k1.getPublicKey(privateKeyBytes, false);

		// garbage bytes
		await expect(Secp256k1PublicKey.importRaw(new Uint8Array([1, 2, 3]))).rejects.toThrow();

		// off-curve uncompressed point with valid X and preserved Y parity bit
		const offCurve = uncompressed.slice();
		offCurve[64]! ^= 0x02;
		await expect(Secp256k1PublicKey.importRaw(offCurve)).rejects.toThrow();

		// hybrid point prefix (0x06 / 0x07)
		const hybrid = uncompressed.slice();
		hybrid[0] = 0x06 + (hybrid[64]! & 1);
		await expect(Secp256k1PublicKey.importRaw(hybrid)).rejects.toThrow();
	});

	it('throws on invalid private key bytes', async () => {
		const order = fromBase16('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
		const aboveOrder = new Uint8Array(32).fill(0xff);

		await expect(Secp256k1PrivateKey.importRaw(new Uint8Array(31))).rejects.toThrowError(TypeError);
		await expect(Secp256k1PrivateKey.importRaw(new Uint8Array(33))).rejects.toThrowError(TypeError);
		await expect(Secp256k1PrivateKey.importRaw(new Uint8Array(32))).rejects.toThrowError(TypeError);
		await expect(Secp256k1PrivateKey.importRaw(order)).rejects.toThrowError(TypeError);
		await expect(Secp256k1PrivateKey.importRaw(aboveOrder)).rejects.toThrowError(TypeError);
	});

	it('imports private keys without specifying public key', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();

		await expect(Secp256k1PrivateKey.importRaw(privateKeyBytes)).resolves.toBeInstanceOf(Secp256k1PrivateKey);
	});

	it('imports keypairs', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();
		const publicKeyBytes = secp256k1.getPublicKey(privateKeyBytes);

		await expect(Secp256k1PrivateKey.importRaw(privateKeyBytes, publicKeyBytes)).resolves.toBeInstanceOf(
			Secp256k1PrivateKey,
		);
	});

	it('throws on mismatching public/private keys', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();
		const otherPrivateKeyBytes = secp256k1.utils.randomSecretKey();
		const otherCompressed = secp256k1.getPublicKey(otherPrivateKeyBytes, true);
		const otherUncompressed = secp256k1.getPublicKey(otherPrivateKeyBytes, false);

		await expect(Secp256k1PrivateKey.importRaw(privateKeyBytes, otherCompressed)).rejects.toThrowError(
			TypeError,
		);
		await expect(Secp256k1PrivateKey.importRaw(privateKeyBytes, otherUncompressed)).rejects.toThrowError(
			TypeError,
		);
		await expect(
			Secp256k1PrivateKeyExportable.importRaw(privateKeyBytes, otherCompressed),
		).rejects.toThrowError(TypeError);
		await expect(
			Secp256k1PrivateKeyExportable.importRaw(privateKeyBytes, otherUncompressed),
		).rejects.toThrowError(TypeError);

		// off-curve uncompressed point with matching X and preserved Y parity bit
		const offCurve = secp256k1.getPublicKey(privateKeyBytes, false);
		offCurve[64]! ^= 0x02;
		await expect(Secp256k1PrivateKey.importRaw(privateKeyBytes, offCurve)).rejects.toThrow();
	});
});

describe('.exportPublicKey()', () => {
	it('exports to did:key', async () => {
		const privateKeyBytes = fromBase64('lnyDNAlX90mUXQaBYz7fu0cM2/ySG6f9sVIH52wvsuk');
		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('did')).resolves.toBe(
			'did:key:zQ3shd5jcqV5FA2nB2rzFNjwkNajyjMVJcG4AhRW8d7AtpBC4',
		);
	});

	it('exports to jwk', async () => {
		const privateKeyBytes = fromBase64('eSSQio9cugt0MFLdy9af2tl7m1EoMO74R0SAx7v5pRc');
		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('jwk')).resolves.toEqual({
			alg: 'ES256K',
			crv: 'secp256k1',
			kty: 'EC',
			key_ops: ['verify'],
			x: 'tvRSr4mycnI5LCglVx1Vbtc5LoLXjpjbVDYN43b2Bq0',
			y: '8U44reoLXDXrtVKkxILGvcSFvf2Xryaq6CjqBjY1jNc',
		});
	});

	it('exports to public multikey', async () => {
		const privateKeyBytes = fromBase64('UuoOmwlwobPzcJoQnMhIufxyQQoFqlkW6bvXf4p1sws');
		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('multikey')).resolves.toBe(
			'zQ3sheGhU9bT91u43Mkov7Qwv7jLNBeTbTCWiPQa8J6qfrKQ1',
		);
	});

	it('exports to raw bytes', async () => {
		const privateKeyBytes = fromBase64('QHo9dl0EkFZ5XSs3kypgi/wXWjjUj7fxGA3yZe5NF3g');
		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('raw')).resolves.toEqual(
			Uint8Array.from([
				2, 221, 137, 228, 117, 38, 237, 54, 85, 92, 151, 237, 8, 113, 194, 67, 122, 206, 124, 170, 87, 77,
				114, 234, 179, 169, 210, 154, 165, 3, 19, 131, 251,
			]),
		);
	});

	it('exports to raw hex', async () => {
		const privateKeyBytes = fromBase64('mLFOaqkgWJ2Pm8yOPayLmpAkehgOx9XOEO0Fj/8/ZIU');
		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('rawHex')).resolves.toBe(
			'03504094e4cf1edaf47c38c14470cf37cafb4a12456e718c89bc3cc3720a9f7e70',
		);
	});

	it('exports public keys imported from compressed bytes', async () => {
		const privateKeyBytes = fromBase64('eSSQio9cugt0MFLdy9af2tl7m1EoMO74R0SAx7v5pRc');
		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);
		const publicKeyBytes = secp256k1.getPublicKey(privateKeyBytes, true);

		const key = await Secp256k1PublicKey.importRaw(publicKeyBytes);

		const raw = await key.exportPublicKey('raw');
		expect(raw).toEqual(publicKeyBytes);
		expect(raw.byteOffset).toBe(0);
		expect(raw.buffer.byteLength).toBe(33);

		await expect(key.exportPublicKey('rawHex')).resolves.toBe(await keypair.exportPublicKey('rawHex'));
		await expect(key.exportPublicKey('multikey')).resolves.toBe(await keypair.exportPublicKey('multikey'));
		await expect(key.exportPublicKey('did')).resolves.toBe(await keypair.exportPublicKey('did'));
		await expect(key.exportPublicKey('jwk')).resolves.toEqual(await keypair.exportPublicKey('jwk'));
	});

	it('exports public keys from keypairs imported with explicit public key bytes', async () => {
		const privateKeyBytes = fromBase64('mLFOaqkgWJ2Pm8yOPayLmpAkehgOx9XOEO0Fj/8/ZIU');
		const compressed = fromBase16('03504094e4cf1edaf47c38c14470cf37cafb4a12456e718c89bc3cc3720a9f7e70');
		const uncompressed = secp256k1.getPublicKey(privateKeyBytes, false);

		const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes, compressed);
		const exportable = await Secp256k1PrivateKeyExportable.importRaw(privateKeyBytes, compressed);
		const keypairUncompressed = await Secp256k1PrivateKey.importRaw(privateKeyBytes, uncompressed);
		const exportableUncompressed = await Secp256k1PrivateKeyExportable.importRaw(
			privateKeyBytes,
			uncompressed,
		);

		await expect(keypair.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(exportable.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(keypairUncompressed.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(exportableUncompressed.exportPublicKey('raw')).resolves.toEqual(compressed);
	});
});

describe('.exportPrivateKey()', () => {
	it('exports keys imported without a public key', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();
		const keypair = await Secp256k1PrivateKeyExportable.importRaw(privateKeyBytes);

		const raw = await keypair.exportPrivateKey('raw');
		expect(raw).toEqual(privateKeyBytes);
		expect(raw.byteOffset).toBe(0);
		expect(raw.buffer.byteLength).toBe(32);
	});

	it('exports keys imported with a public key', async () => {
		const privateKeyBytes = secp256k1.utils.randomSecretKey();
		const keypair = await Secp256k1PrivateKeyExportable.importRaw(
			privateKeyBytes,
			secp256k1.getPublicKey(privateKeyBytes),
		);

		await expect(keypair.exportPrivateKey('raw')).resolves.toEqual(privateKeyBytes);
	});

	it('exports generated keys', async () => {
		const keypair = await Secp256k1PrivateKeyExportable.createKeypair();
		const privateKeyBytes = await keypair.exportPrivateKey('raw');

		const reimported = await Secp256k1PrivateKeyExportable.importRaw(privateKeyBytes);
		await expect(reimported.exportPrivateKey('raw')).resolves.toEqual(privateKeyBytes);
	});

	it('exports to jwk', async () => {
		const privateKeyBytes = fromBase64('eSSQio9cugt0MFLdy9af2tl7m1EoMO74R0SAx7v5pRc');
		const keypair = await Secp256k1PrivateKeyExportable.importRaw(privateKeyBytes);

		await expect(keypair.exportPrivateKey('jwk')).resolves.toEqual({
			alg: 'ES256K',
			crv: 'secp256k1',
			kty: 'EC',
			key_ops: ['sign'],
			x: 'tvRSr4mycnI5LCglVx1Vbtc5LoLXjpjbVDYN43b2Bq0',
			y: '8U44reoLXDXrtVKkxILGvcSFvf2Xryaq6CjqBjY1jNc',
			d: 'eSSQio9cugt0MFLdy9af2tl7m1EoMO74R0SAx7v5pRc',
		});
	});

	it('handles boundary scalars (1 and n - 1)', async () => {
		const minScalar = new Uint8Array(32);
		minScalar[31] = 1;
		const maxScalar = fromBase16('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140');

		for (const scalar of [minScalar, maxScalar]) {
			const keypair = await Secp256k1PrivateKeyExportable.importRaw(scalar);
			await expect(keypair.exportPrivateKey('raw')).resolves.toEqual(scalar);
			await expect(keypair.exportPublicKey('raw')).resolves.toEqual(secp256k1.getPublicKey(scalar));
		}
	});
});

describe('interop tests', () => {
	it('handles valid low-S signature', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdUn/FEznOndsz/qgiYb89zwxYCbB71f7yQK5Lr7NasfoA`,
			publicDidKey: `did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.publicDidKey);
		expect(parsed.type).toBe('secp256k1');

		const keypair = await Secp256k1PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(true);
	});

	it('throws on high-S signature by default', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdXYA67MYxYiTMAVfdnkDCMN9S5B3vHosRe07aORmoshoQ`,
			publicDidKey: `did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.publicDidKey);
		expect(parsed.type).toBe('secp256k1');

		const keypair = await Secp256k1PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(false);
	});

	it('handles high-S signature when specified', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdXYA67MYxYiTMAVfdnkDCMN9S5B3vHosRe07aORmoshoQ`,
			publicDidKey: `did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.publicDidKey);
		expect(parsed.type).toBe('secp256k1');

		const keypair = await Secp256k1PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes, { allowMalleableSig: true });

		expect(isValidSig).toBe(true);
	});

	it('throws on DER-encoded signature', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `MEUCIQCWumUqJqOCqInXF7AzhIRg2MhwRz2rWZcOEsOjPmNItgIgXJH7RnqfYY6M0eg33wU0sFYDlprwdOcpRn78Sz5ePgk`,
			publicDidKey: `did:key:zQ3shnriYMXc8wvkbJqfNWh5GXn2bVAeqTC92YuNbek4npqGF`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.publicDidKey);
		expect(parsed.type).toBe('secp256k1');

		const keypair = await Secp256k1PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(false);
	});

	it('throws on DER-encoded signature crafted to look like compact signature', async () => {
		const payload = {
			message: `V3pYaEhvTGlrVkJhMGdOZw`,
			sig: `MD4CHRwVbupYdWlkNoZkAalJj4m2aRaFCvuKf+vjXh6kAh0RiqzBBCJsol9VNOVX6GcbSHj/sNAixbnlVOqK0w`,
			publicDidKey: `did:key:zQ3shWScmW4msQ7wxwgX4P2nvocGtfxwfxQGSLw7kSCoVMRq9`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.publicDidKey);
		expect(parsed.type).toBe('secp256k1');

		const keypair = await Secp256k1PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(false);
	});

	it('derives the expected did:key', async () => {
		const inputs = [
			{
				privateKeyBytesHex: '9085d2bef69286a6cbb51623c8fa258629945cd55ca705cc4e66700396894e0c',
				publicDidKey: 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme',
			},
			{
				privateKeyBytesHex: 'f0f4df55a2b3ff13051ea814a8f24ad00f2e469af73c363ac7e9fb999a9072ed',
				publicDidKey: 'did:key:zQ3shtxV1FrJfhqE1dvxYRcCknWNjHc3c5X1y3ZSoPDi2aur2',
			},
			{
				privateKeyBytesHex: '6b0b91287ae3348f8c2f2552d766f30e3604867e34adc37ccbb74a8e6b893e02',
				publicDidKey: 'did:key:zQ3shZc2QzApp2oymGvQbzP8eKheVshBHbU4ZYjeXqwSKEn6N',
			},
			{
				privateKeyBytesHex: 'c0a6a7c560d37d7ba81ecee9543721ff48fea3e0fb827d42c1868226540fac15',
				publicDidKey: 'did:key:zQ3shadCps5JLAHcZiuX5YUtWHHL8ysBJqFLWvjZDKAWUBGzy',
			},
			{
				privateKeyBytesHex: '175a232d440be1e0788f25488a73d9416c04b6f924bea6354bf05dd2f1a75133',
				publicDidKey: 'did:key:zQ3shptjE6JwdkeKN4fcpnYQY3m9Cet3NiHdAfpvSUZBFoKBj',
			},
		];

		for (const { privateKeyBytesHex, publicDidKey } of inputs) {
			const privateKeyBytes = fromBase16(privateKeyBytesHex);
			const keypair = await Secp256k1PrivateKey.importRaw(privateKeyBytes);

			expect<string>(await keypair.exportPublicKey('did')).toBe(publicDidKey);
		}
	});
});
