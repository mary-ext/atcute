import { expect, it } from 'vitest';

import { generateDpopKey } from './generate-key.ts';

it.each([
	['ES256 by default', undefined, { alg: 'ES256', crv: 'P-256' }],
	['ES256 for an empty list', [], { alg: 'ES256', crv: 'P-256' }],
	['the shortest key within a family', ['ES512', 'ES384', 'ES256'], { alg: 'ES256', crv: 'P-256' }],
	['ES over PS and RS', ['RS256', 'PS256', 'ES384'], { alg: 'ES384', crv: 'P-384' }],
	['the only algorithm it knows', ['ES256K', 'ES512'], { alg: 'ES512', crv: 'P-521' }],
])('generates %s', async (_name, supportedAlgs, expected) => {
	expect(await generateDpopKey(supportedAlgs)).toMatchObject({
		...expected,
		kty: 'EC',
		x: expect.any(String),
		y: expect.any(String),
		d: expect.any(String),
	});
});

it('throws if it knows none of the algorithms', async () => {
	await expect(generateDpopKey(['ES256K'])).rejects.toThrow('no supported algorithms provided');
});
