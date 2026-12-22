import { testKeypairBackend } from '../_test-util/keypair-suite.ts';

import { P256PrivateKey, P256PrivateKeyExportable, P256PublicKey } from './p256-node.ts';

testKeypairBackend('p256', {
	PublicKey: P256PublicKey,
	PrivateKey: P256PrivateKey,
	PrivateKeyExportable: P256PrivateKeyExportable,
});
