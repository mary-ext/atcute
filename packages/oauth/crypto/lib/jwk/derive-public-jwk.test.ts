import { describe, expect, it } from 'vitest';

import { generateClientAssertionKey } from '../client-assertion/index.ts';

import { derivePublicJwk } from './index.ts';

describe('derivePublicJwk', () => {
	it('leaves lifecycle fields undefined when absent on private key', async () => {
		const priv = await generateClientAssertionKey('k1', 'ES256');
		const pub = derivePublicJwk(priv, priv.kid, priv.alg);

		expect('d' in pub).toBe(false);
		expect(pub.nbf).toBeUndefined();
		expect(pub.exp).toBeUndefined();
		expect(pub.revoked).toBeUndefined();
	});

	it('preserves nbf, exp, and revoked on derived public key', async () => {
		const priv = await generateClientAssertionKey('k2', 'ES256');
		const withLifecycle = {
			...priv,
			nbf: 1_700_000_000,
			exp: 1_800_000_000,
			revoked: { revoked_at: 1_750_000_000, reason: 'rotated' },
		};

		const pub = derivePublicJwk(withLifecycle, withLifecycle.kid, withLifecycle.alg);

		expect('d' in pub).toBe(false);
		expect(pub.nbf).toBe(1_700_000_000);
		expect(pub.exp).toBe(1_800_000_000);
		expect(pub.revoked).toEqual({ revoked_at: 1_750_000_000, reason: 'rotated' });
	});
});
