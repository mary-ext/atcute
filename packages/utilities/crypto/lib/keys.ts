import { P256PrivateKey, P256PublicKey } from '#keypairs/p256';
import { Secp256k1PrivateKey, Secp256k1PublicKey } from '#keypairs/secp256k1';

import type { FoundPrivateKey, FoundPublicKey } from './multibase.ts';
import type { PrivateKey, PublicKey } from './types.ts';

/**
 * imports a parsed public key into a {@link PublicKey} instance
 *
 * @param key parsed public key material
 * @returns imported public key
 */
export const importPublicKey = async (key: FoundPublicKey): Promise<PublicKey> => {
	switch (key.type) {
		case 'p256': {
			return await P256PublicKey.importRaw(key.publicKeyBytes);
		}
		case 'secp256k1': {
			return await Secp256k1PublicKey.importRaw(key.publicKeyBytes);
		}
	}
};

/**
 * imports a parsed private key into a {@link PrivateKey} instance
 *
 * @param key parsed private key material
 * @returns imported private key
 */
export const importPrivateKey = async (key: FoundPrivateKey): Promise<PrivateKey> => {
	switch (key.type) {
		case 'p256': {
			return await P256PrivateKey.importRaw(key.privateKeyBytes);
		}
		case 'secp256k1': {
			return await Secp256k1PrivateKey.importRaw(key.privateKeyBytes);
		}
	}
};
