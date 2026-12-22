import { expect, it } from 'vitest';

import { testKeypairBackend } from '../_test-util/keypair-suite.ts';

import { P256PrivateKey, P256PrivateKeyExportable, P256PublicKey } from './p256-web.ts';

testKeypairBackend('p256', {
	PublicKey: P256PublicKey,
	PrivateKey: P256PrivateKey,
	PrivateKeyExportable: P256PrivateKeyExportable,
});

it('imports private keys as non-extractable unless exportable', async () => {
	const secret = new Uint8Array(32).fill(1);

	const keypair = await P256PrivateKey.importRaw(secret);
	const exportable = await P256PrivateKeyExportable.importRaw(secret);

	expect(keypair).toMatchObject({ _privateKey: { extractable: false } });
	expect(exportable).toMatchObject({ _privateKey: { extractable: true } });
});
