import { testKeypairBackend } from '../_test-util/keypair-suite.ts';

import { Secp256k1PrivateKey, Secp256k1PrivateKeyExportable, Secp256k1PublicKey } from './secp256k1-node.ts';

testKeypairBackend('secp256k1', {
	PublicKey: Secp256k1PublicKey,
	PrivateKey: Secp256k1PrivateKey,
	PrivateKeyExportable: Secp256k1PrivateKeyExportable,
});
