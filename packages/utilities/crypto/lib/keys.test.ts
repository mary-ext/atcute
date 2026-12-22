import { describe, expect, it } from 'vitest';

import {
	P256PrivateKeyExportable,
	Secp256k1PrivateKeyExportable,
	getPublicKeyFromDidController,
	importPrivateKey,
	importPublicKey,
	parseDidKey,
	parsePrivateMultikey,
	verifySig,
	verifySigWithDidKey,
} from './index.ts';

describe('importPublicKey and importPrivateKey', () => {
	it.each([
		['p256', () => P256PrivateKeyExportable.createKeypair()],
		['secp256k1', () => Secp256k1PrivateKeyExportable.createKeypair()],
	] as const)('imports %s public and private keys and round-trips signatures', async (type, create) => {
		const original = await create();
		const didKey = await original.exportPublicKey('did');
		const multikey = await original.exportPublicKey('multikey');
		const privateMultikey = await original.exportPrivateKey('multikey');

		const importedPrivate = await importPrivateKey(parsePrivateMultikey(privateMultikey));
		const importedFromDid = await importPublicKey(parseDidKey(didKey));
		const importedFromController = await importPublicKey(
			getPublicKeyFromDidController({ type: 'Multikey', publicKeyMultibase: multikey }),
		);

		expect(importedPrivate.type).toBe(type);
		expect(importedFromDid.type).toBe(type);
		expect(await importedPrivate.exportPublicKey('did')).toBe(didKey);
		expect(await importedFromDid.exportPublicKey('did')).toBe(didKey);
		expect(await importedFromController.exportPublicKey('did')).toBe(didKey);

		const data = new Uint8Array([1, 2, 3, 4]);
		const sig = await importedPrivate.sign(data);

		expect(await importedFromDid.verify(sig, data)).toBe(true);
		expect(await importedFromController.verify(sig, data)).toBe(true);
		expect(await verifySig(parseDidKey(didKey), sig, data)).toBe(true);
	});
});

describe('verifySigWithDidKey', () => {
	it('verifies signatures, and the expected algorithm', async () => {
		const keypair = await P256PrivateKeyExportable.createKeypair();
		const did = await keypair.exportPublicKey('did');
		const data = new Uint8Array([1, 2, 3, 4]);
		const sig = await keypair.sign(data);

		expect(await verifySigWithDidKey(did, sig, data)).toBe(true);
		expect(await verifySigWithDidKey(did, sig, data, { jwtAlg: 'ES256' })).toBe(true);
		expect(await verifySigWithDidKey(did, sig, new Uint8Array([1]))).toBe(false);

		await expect(verifySigWithDidKey(did, sig, data, { jwtAlg: 'ES256K' })).rejects.toThrow(
			/expected ES256K/,
		);
	});
});
