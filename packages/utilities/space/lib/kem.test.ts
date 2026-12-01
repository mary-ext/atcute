import {
	P256PrivateKeyExportable,
	P256_PUBLIC_PREFIX,
	Secp256k1PrivateKeyExportable,
	compressPoint,
} from '@atcute/crypto';
import { fromBase16, toBase58Btc } from '@atcute/multibase';
import { concat } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { decapsulateSpaceMacKey, encapsulateSpaceMacKey, p256DidKeyFromVerificationMaterial } from './kem.ts';

describe('HPKE space MAC KEM', () => {
	it('encapsulates and decapsulates the same 32-byte shared secret', async () => {
		const author = await P256PrivateKeyExportable.createKeypair();
		const authorDid = await author.exportPublicKey('did');
		const authorRawPriv = await author.exportPrivateKey('raw');

		const { keyShare, secret } = await encapsulateSpaceMacKey(authorDid);
		expect(keyShare.startsWith('did:key:zDna')).toBe(true);
		expect(secret).toHaveLength(32);

		const decap = await decapsulateSpaceMacKey(authorRawPriv, keyShare, authorDid);
		expect(decap).toEqual({ ok: true, value: secret });

		// also works without passing recipientKemDidKey when given raw scalar
		const decapInferred = await decapsulateSpaceMacKey(authorRawPriv, keyShare);
		expect(decapInferred).toEqual({ ok: true, value: secret });
	});

	it('uses a fresh key share per encapsulation', async () => {
		const author = await P256PrivateKeyExportable.createKeypair();
		const authorDid = await author.exportPublicKey('did');

		const a = await encapsulateSpaceMacKey(authorDid);
		const b = await encapsulateSpaceMacKey(authorDid);
		expect(a.keyShare).not.toBe(b.keyShare);
		expect(a.secret).not.toEqual(b.secret);
	});

	it('matches RFC 9180 / Go crypto/hpke golden test vector', async () => {
		const enc = fromBase16(
			'04d804370b7e24b94749eb1dc8df6d4d4a5d75f9effad01739ebcad5c54a40d57aaa8b4190fc124dbde2e4f1e1d1b012a3bc4038157dc29b55533a932306d8d38d',
		);
		const skRm = fromBase16('62c3868357a464f8461d03aa0182c7cebcde841036aea7230ddc7339f1088346');
		const expectedSecret = fromBase16('2060e0558d1b34c10086bc137f849bb79ba59fcdc30544418e35c9cd301f0d0d');

		const keyShare = `did:key:z${toBase58Btc(concat([P256_PUBLIC_PREFIX, compressPoint(enc)]))}`;
		const res = await decapsulateSpaceMacKey(skRm, keyShare);
		expect(res).toEqual({ ok: true, value: expectedSecret });
	});

	it('rejects non-P-256 and malformed keys', async () => {
		const k256 = await Secp256k1PrivateKeyExportable.createKeypair();
		const k256Did = await k256.exportPublicKey('did');

		await expect(encapsulateSpaceMacKey(k256Did)).rejects.toThrow(/P-256/);
		await expect(encapsulateSpaceMacKey('did:key:nope')).rejects.toThrow(/invalid KEM key/);

		const author = await P256PrivateKeyExportable.createKeypair();
		const authorRawPriv = await author.exportPrivateKey('raw');
		const badShare = await decapsulateSpaceMacKey(authorRawPriv, k256Did);
		expect(badShare.ok).toBe(false);
	});

	it('normalizes Multikey and EcdsaSecp256r1VerificationKey2019 verification material', async () => {
		const author = await P256PrivateKeyExportable.createKeypair();
		const authorDid = await author.exportPublicKey('did');
		const multikey = await author.exportPublicKey('multikey');
		const rawCompressed = await author.exportPublicKey('raw');

		expect(p256DidKeyFromVerificationMaterial({ type: 'Multikey', publicKeyMultibase: multikey })).toEqual({
			ok: true,
			value: authorDid,
		});

		expect(
			p256DidKeyFromVerificationMaterial({
				type: 'EcdsaSecp256r1VerificationKey2019',
				publicKeyMultibase: `z${toBase58Btc(rawCompressed)}`,
			}),
		).toEqual({
			ok: true,
			value: authorDid,
		});

		const k256 = await Secp256k1PrivateKeyExportable.createKeypair();
		const k256Res = p256DidKeyFromVerificationMaterial({
			type: 'Multikey',
			publicKeyMultibase: await k256.exportPublicKey('multikey'),
		});
		expect(k256Res.ok).toBe(false);
	});
});
