import { fromBase16, fromBase58Btc, fromBase64 } from '@atcute/multibase';
import { toSha256 } from '@atcute/uint8array';

import { p256 } from '@noble/curves/nist.js';
import { describe, expect, it } from 'vitest';

import { parseDidKey, parsePrivateMultikey } from '../multibase.ts';

import { P256PrivateKey, P256PrivateKeyExportable, P256PublicKey } from './p256-node.ts';
import { P256PrivateKeyExportable as WebP256PrivateKeyExportable } from './p256-web.ts';

it('creates a valid keypair', async () => {
	const keypair = await P256PrivateKeyExportable.createKeypair();

	const [privateKeyBytes, publicKeyBytes] = await Promise.all([
		keypair.exportPrivateKey('raw'),
		keypair.exportPublicKey('raw'),
	]);

	expect(p256.utils.isValidSecretKey(privateKeyBytes)).toBe(true);
	expect(publicKeyBytes).toEqual(p256.getPublicKey(privateKeyBytes));
});

it('produces valid signatures', async () => {
	const privateKeyBytes = p256.utils.randomSecretKey();
	const publicKeyBytes = p256.getPublicKey(privateKeyBytes);

	const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

	const data = Uint8Array.from([152, 84, 29, 213, 69, 13, 230, 62, 38, 206, 124, 121, 187, 144, 24, 149]);

	const hash = await toSha256(data);
	const sig = await keypair.sign(data);

	await expect(keypair.verify(sig, data)).resolves.toBe(true);

	expect(p256.verify(sig, hash, publicKeyBytes, { prehash: false, format: 'compact', lowS: true })).toBe(
		true,
	);
	expect(p256.verify(sig, hash, publicKeyBytes, { prehash: false, format: 'der' })).toBe(false);
});

it('rejects signatures that are not 64 bytes', async () => {
	const privateKeyBytes = p256.utils.randomSecretKey();
	const publicKeyBytes = p256.getPublicKey(privateKeyBytes);
	const key = await P256PublicKey.importRaw(publicKeyBytes);

	const data = Uint8Array.from([190, 1, 153, 17, 7, 119, 192, 24]);

	for (const sig of [new Uint8Array(0), new Uint8Array(63), new Uint8Array(65)]) {
		await expect(key.verify(sig, data)).resolves.toBe(false);
		await expect(key.verify(sig, data, { allowMalleableSig: true })).resolves.toBe(false);
	}
});

it('verifies valid signatures', async () => {
	const privateKeyBytes = p256.utils.randomSecretKey();
	const publicKeyBytes = p256.getPublicKey(privateKeyBytes);

	const keypair = await P256PublicKey.importRaw(publicKeyBytes);

	const data = Uint8Array.from([190, 1, 153, 17, 7, 119, 192, 24, 126, 222, 91, 27, 245, 223, 150, 162]);

	const hash = await toSha256(data);
	const sig = p256.sign(hash, privateKeyBytes, { prehash: false, lowS: true });

	await expect(keypair.verify(sig, data)).resolves.toBe(true);
});

describe('.importRaw()', () => {
	it('imports public keys', async () => {
		const privateKeyBytes = p256.utils.randomSecretKey();
		const compressed = p256.getPublicKey(privateKeyBytes, true);
		const uncompressed = p256.getPublicKey(privateKeyBytes, false);

		const fromCompressed = await P256PublicKey.importRaw(compressed);
		const fromUncompressed = await P256PublicKey.importRaw(uncompressed);

		expect(fromCompressed).toBeInstanceOf(P256PublicKey);
		expect(fromUncompressed).toBeInstanceOf(P256PublicKey);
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
		const privateKeyBytes = p256.utils.randomSecretKey();
		const uncompressed = p256.getPublicKey(privateKeyBytes, false);

		// garbage bytes
		await expect(P256PublicKey.importRaw(new Uint8Array([1, 2, 3]))).rejects.toThrow();

		// off-curve uncompressed point with valid X and preserved Y parity bit
		const offCurve = uncompressed.slice();
		offCurve[64]! ^= 0x02;
		await expect(P256PublicKey.importRaw(offCurve)).rejects.toThrow();

		// hybrid point prefix (0x06 / 0x07)
		const hybrid = uncompressed.slice();
		hybrid[0] = 0x06 + (hybrid[64]! & 1);
		await expect(P256PublicKey.importRaw(hybrid)).rejects.toThrow();
	});

	it('throws on invalid private key bytes', async () => {
		const order = fromBase16('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
		const aboveOrder = new Uint8Array(32).fill(0xff);

		await expect(P256PrivateKey.importRaw(new Uint8Array(31))).rejects.toThrowError(TypeError);
		await expect(P256PrivateKey.importRaw(new Uint8Array(33))).rejects.toThrowError(TypeError);
		await expect(P256PrivateKey.importRaw(new Uint8Array(32))).rejects.toThrowError(TypeError);
		await expect(P256PrivateKey.importRaw(order)).rejects.toThrowError(TypeError);
		await expect(P256PrivateKey.importRaw(aboveOrder)).rejects.toThrowError(TypeError);
	});

	it('imports private keys without specifying public key', async () => {
		const privateKeyBytes = p256.utils.randomSecretKey();

		await expect(P256PrivateKey.importRaw(privateKeyBytes)).resolves.toBeInstanceOf(P256PrivateKey);
	});

	it('imports keypairs', async () => {
		const privateKeyBytes = p256.utils.randomSecretKey();
		const publicKeyBytes = p256.getPublicKey(privateKeyBytes);

		await expect(P256PrivateKey.importRaw(privateKeyBytes, publicKeyBytes)).resolves.toBeInstanceOf(
			P256PrivateKey,
		);
	});

	it('throws on mismatching public/private keys', async () => {
		const privateKeyBytes = p256.utils.randomSecretKey();
		const otherPrivateKeyBytes = p256.utils.randomSecretKey();
		const otherCompressed = p256.getPublicKey(otherPrivateKeyBytes, true);
		const otherUncompressed = p256.getPublicKey(otherPrivateKeyBytes, false);

		await expect(P256PrivateKey.importRaw(privateKeyBytes, otherCompressed)).rejects.toThrowError(TypeError);
		await expect(P256PrivateKey.importRaw(privateKeyBytes, otherUncompressed)).rejects.toThrowError(
			TypeError,
		);
		await expect(P256PrivateKeyExportable.importRaw(privateKeyBytes, otherCompressed)).rejects.toThrowError(
			TypeError,
		);
		await expect(P256PrivateKeyExportable.importRaw(privateKeyBytes, otherUncompressed)).rejects.toThrowError(
			TypeError,
		);

		// off-curve uncompressed point with matching X and preserved Y parity bit
		const offCurve = p256.getPublicKey(privateKeyBytes, false);
		offCurve[64]! ^= 0x02;
		await expect(P256PrivateKey.importRaw(privateKeyBytes, offCurve)).rejects.toThrow();
	});
});

describe('.exportPublicKey()', () => {
	it('exports to did:key', async () => {
		const privateKeyBytes = fromBase64('b2vDXk9p9Kh7f9u0xti4Rjx4+tT28q4XYPmfI7pxzAc');
		const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('did')).resolves.toBe(
			'did:key:zDnaevURQesjPkE2ACUx9kwopEeKVMK2zjP7A5HacsZMmCxcB',
		);
	});

	it('exports to jwk', async () => {
		const privateKeyBytes = fromBase64('rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU');
		const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('jwk')).resolves.toEqual({
			ext: true,
			crv: 'P-256',
			kty: 'EC',
			key_ops: ['verify'],
			x: 'mxjzkh8DQT-08wXHzNI1DJxhoq1JHyada1TRFY2Axx8',
			y: 'QjXoWjORY7B5whibAmh2DunhbKDeOxOnWygGtiTzdzA',
		});
	});

	it('exports to public multikey', async () => {
		const privateKeyBytes = fromBase64('M5deCDwbAmRW3qL9ws6vfZjSedY6XmjYxFAohQxLR9k');
		const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('multikey')).resolves.toBe(
			'zDnaep6ZR8mk6b78W8wwawTwANTmRabwCRoEbSuUsw6AHUsYB',
		);
	});

	it('exports to raw hex', async () => {
		const privateKeyBytes = fromBase64('Q3LCvMkLKh4kHr6COEpMiwXTea5ydf748jFVcFSvfZ0');
		const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('rawHex')).resolves.toBe(
			'039474b445c1fa58cfa29018f0fc12a2e766a7caf2d22753d2e064764565c7f27e',
		);
	});

	it('exports to raw', async () => {
		const privateKeyBytes = fromBase64('VgaIrt49A1E64Yy0TPXatKf6VCfqd4ktkYfVOsohFDg');
		const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

		await expect(keypair.exportPublicKey('raw')).resolves.toEqual(
			Uint8Array.from([
				3, 122, 46, 223, 211, 157, 130, 79, 42, 12, 145, 102, 229, 171, 83, 54, 75, 125, 249, 21, 246, 189,
				16, 39, 57, 48, 219, 158, 138, 171, 140, 162, 90,
			]),
		);
	});

	it('exports public keys imported from compressed bytes', async () => {
		const privateKeyBytes = fromBase64('rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU');
		const keypair = await P256PrivateKey.importRaw(privateKeyBytes);
		const publicKeyBytes = p256.getPublicKey(privateKeyBytes, true);

		const key = await P256PublicKey.importRaw(publicKeyBytes);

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
		const privateKeyBytes = fromBase64('Q3LCvMkLKh4kHr6COEpMiwXTea5ydf748jFVcFSvfZ0');
		const compressed = fromBase16('039474b445c1fa58cfa29018f0fc12a2e766a7caf2d22753d2e064764565c7f27e');
		const uncompressed = p256.getPublicKey(privateKeyBytes, false);

		const keypair = await P256PrivateKey.importRaw(privateKeyBytes, compressed);
		const exportable = await P256PrivateKeyExportable.importRaw(privateKeyBytes, compressed);
		const keypairUncompressed = await P256PrivateKey.importRaw(privateKeyBytes, uncompressed);
		const exportableUncompressed = await P256PrivateKeyExportable.importRaw(privateKeyBytes, uncompressed);

		await expect(keypair.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(exportable.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(keypairUncompressed.exportPublicKey('raw')).resolves.toEqual(compressed);
		await expect(exportableUncompressed.exportPublicKey('raw')).resolves.toEqual(compressed);
	});
});

describe('.exportPrivateKey()', () => {
	it('exports keys imported without a public key', async () => {
		const privateKeyBytes = fromBase64('b2vDXk9p9Kh7f9u0xti4Rjx4+tT28q4XYPmfI7pxzAc');
		const keypair = await P256PrivateKeyExportable.importRaw(privateKeyBytes);

		const raw = await keypair.exportPrivateKey('raw');
		expect(raw).toEqual(privateKeyBytes);
		expect(raw.byteOffset).toBe(0);
		expect(raw.buffer.byteLength).toBe(32);
	});

	it('exports keys imported with a public key', async () => {
		const privateKeyBytes = fromBase64('rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU');
		const keypair = await P256PrivateKeyExportable.importRaw(
			privateKeyBytes,
			p256.getPublicKey(privateKeyBytes),
		);

		await expect(keypair.exportPrivateKey('raw')).resolves.toEqual(privateKeyBytes);
	});

	it('exports generated keys', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const privateKeyBytes = await keypair.exportPrivateKey('raw');

		const reimported = await P256PrivateKeyExportable.importRaw(privateKeyBytes);
		await expect(reimported.exportPrivateKey('raw')).resolves.toEqual(privateKeyBytes);
	});

	it('exports to jwk', async () => {
		const privateKeyBytes = fromBase64('rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU');
		const keypair = await P256PrivateKeyExportable.importRaw(privateKeyBytes);

		await expect(keypair.exportPrivateKey('jwk')).resolves.toEqual({
			ext: true,
			crv: 'P-256',
			kty: 'EC',
			key_ops: ['sign'],
			x: 'mxjzkh8DQT-08wXHzNI1DJxhoq1JHyada1TRFY2Axx8',
			y: 'QjXoWjORY7B5whibAmh2DunhbKDeOxOnWygGtiTzdzA',
			d: 'rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU',
		});
	});

	it('exports to multikey and rawHex', async () => {
		const privateKeyBytes = fromBase64('rh7915PGO1Nh8CNyx86LmZvh7ZOccv6b4kIm0uKu9zU');
		const keypair = await P256PrivateKeyExportable.importRaw(privateKeyBytes);
		const webKeypair = await WebP256PrivateKeyExportable.importRaw(privateKeyBytes);

		const [multikey, rawHex] = await Promise.all([
			keypair.exportPrivateKey('multikey'),
			keypair.exportPrivateKey('rawHex'),
		]);

		expect(multikey).toBe(await webKeypair.exportPrivateKey('multikey'));
		expect(rawHex).toBe(await webKeypair.exportPrivateKey('rawHex'));
		expect(parsePrivateMultikey(multikey)).toEqual({ type: 'p256', privateKeyBytes });
	});

	it('handles boundary scalars (1 and n - 1)', async () => {
		const minScalar = new Uint8Array(32);
		minScalar[31] = 1;
		const maxScalar = fromBase16('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632550');

		for (const scalar of [minScalar, maxScalar]) {
			const keypair = await P256PrivateKeyExportable.importRaw(scalar);
			await expect(keypair.exportPrivateKey('raw')).resolves.toEqual(scalar);
			await expect(keypair.exportPublicKey('raw')).resolves.toEqual(p256.getPublicKey(scalar));
		}
	});
});

describe('interop tests', () => {
	it('handles low-S signature', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoJWExHptCfduPleDbG3rko3YZnn9Lw0IjpixVmexJDegg`,
			didKey: `did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.didKey);
		expect(parsed.type).toBe('p256');

		const keypair = await P256PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(true);
	});

	it('throws on high-S signature by default', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoKp7O4VS9giSAah8k5IUbXIW00SuOrjfEqQ9HEkN9JGzw`,
			didKey: `did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.didKey);
		expect(parsed.type).toBe('p256');

		const keypair = await P256PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(false);
	});

	it('handles high-S signature when specified', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoKp7O4VS9giSAah8k5IUbXIW00SuOrjfEqQ9HEkN9JGzw`,
			didKey: `did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.didKey);
		expect(parsed.type).toBe('p256');

		const keypair = await P256PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes, { allowMalleableSig: true });

		expect(isValidSig).toBe(true);
	});

	it('throws on DER-encoded signature', async () => {
		const payload = {
			message: `oWVoZWxsb2V3b3JsZA`,
			sig: `MEQCIFxYelWJ9lNcAVt+jK0y/T+DC/X4ohFZ+m8f9SEItkY1AiACX7eXz5sgtaRrz/SdPR8kprnbHMQVde0T2R8yOTBweA`,
			didKey: `did:key:zDnaeT6hL2RnTdUhAPLij1QBkhYZnmuKyM7puQLW1tkF4Zkt8`,
		};

		const messageBytes = fromBase64(payload.message);
		const sigBytes = fromBase64(payload.sig);

		const parsed = parseDidKey(payload.didKey);
		expect(parsed.type).toBe('p256');

		const keypair = await P256PublicKey.importRaw(parsed.publicKeyBytes);
		const isValidSig = await keypair.verify(sigBytes, messageBytes);

		expect(isValidSig).toBe(false);
	});

	it('derives the expected did:key', async () => {
		const inputs = [
			{
				privateKeyBytesBase58: '9p4VRzdmhsnq869vQjVCTrRry7u4TtfRxhvBFJTGU2Cp',
				publicDidKey: 'did:key:zDnaeTiq1PdzvZXUaMdezchcMJQpBdH2VN4pgrrEhMCCbmwSb',
			},
		];

		for (const { privateKeyBytesBase58, publicDidKey } of inputs) {
			const privateKeyBytes = fromBase58Btc(privateKeyBytesBase58);
			const keypair = await P256PrivateKey.importRaw(privateKeyBytes);

			expect<string>(await keypair.exportPublicKey('did')).toBe(publicDidKey);
		}
	});
});
