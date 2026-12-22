import { P256PrivateKeyExportable, Secp256k1PrivateKeyExportable } from '@atcute/crypto';
import { toBase58Btc } from '@atcute/multibase';

import { describe, expect, it } from 'vitest';

import { SpaceKemError } from './errors.ts';
import { decapsulate, encapsulate, p256DidKeyFromVerificationMaterial } from './kem.ts';

describe('HPKE space MAC KEM', () => {
	it('encapsulates and decapsulates the same 32-byte shared secret', async () => {
		const author = await P256PrivateKeyExportable.createKeypair();
		const authorDid = await author.exportPublicKey('did');
		const authorRawPriv = await author.exportPrivateKey('raw');

		const { keyShare, secret } = await encapsulate(authorDid);
		expect(keyShare.startsWith('did:key:zDna')).toBe(true);
		expect(secret).toHaveLength(32);

		const decap = await decapsulate(authorRawPriv, keyShare, authorDid);
		expect(decap).toEqual(secret);

		// also works without passing recipientKemDidKey when given raw scalar
		const decapInferred = await decapsulate(authorRawPriv, keyShare);
		expect(decapInferred).toEqual(secret);
	});

	it('uses a fresh key share per encapsulation', async () => {
		const author = await P256PrivateKeyExportable.createKeypair();
		const authorDid = await author.exportPublicKey('did');

		const a = await encapsulate(authorDid);
		const b = await encapsulate(authorDid);
		expect(a.keyShare).not.toBe(b.keyShare);
		expect(a.secret).not.toEqual(b.secret);
	});

	it('rejects non-P-256 and malformed keys', async () => {
		const k256 = await Secp256k1PrivateKeyExportable.createKeypair();
		const k256Did = await k256.exportPublicKey('did');

		await expect(encapsulate(k256Did)).rejects.toThrow(/P-256/);
		await expect(encapsulate('did:key:nope')).rejects.toThrow(/invalid KEM key/);

		const author = await P256PrivateKeyExportable.createKeypair();
		const authorRawPriv = await author.exportPrivateKey('raw');
		await expect(decapsulate(authorRawPriv, k256Did)).rejects.toThrow(SpaceKemError);
	});

	it('normalizes Multikey and EcdsaSecp256r1VerificationKey2019 verification material', async () => {
		const author = await P256PrivateKeyExportable.createKeypair();
		const authorDid = await author.exportPublicKey('did');
		const multikey = await author.exportPublicKey('multikey');
		const rawCompressed = await author.exportPublicKey('raw');

		expect(p256DidKeyFromVerificationMaterial({ type: 'Multikey', publicKeyMultibase: multikey })).toBe(
			authorDid,
		);

		expect(
			p256DidKeyFromVerificationMaterial({
				type: 'EcdsaSecp256r1VerificationKey2019',
				publicKeyMultibase: `z${toBase58Btc(rawCompressed)}`,
			}),
		).toBe(authorDid);

		const k256 = await Secp256k1PrivateKeyExportable.createKeypair();
		const k256Multikey = await k256.exportPublicKey('multikey');
		expect(() =>
			p256DidKeyFromVerificationMaterial({
				type: 'Multikey',
				publicKeyMultibase: k256Multikey,
			}),
		).toThrow(SpaceKemError);
	});
});
