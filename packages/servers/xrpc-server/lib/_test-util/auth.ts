import type { DidDocument } from '@atcute/identity';
import type { Did } from '@atcute/lexicons';

import { assert, expect } from 'vitest';

import { AuthRequiredError } from '../main/xrpc-error.ts';

/** builds a DID document, holding `multikey` as its `#atproto` signing key */
export const didDocument = (did: Did, multikey?: string): DidDocument => ({
	'@context': ['https://www.w3.org/ns/did/v1'],
	id: did,
	verificationMethod:
		multikey !== undefined
			? [{ id: `${did}#atproto`, type: 'Multikey', controller: did, publicKeyMultibase: multikey }]
			: [],
});

/** asserts that a promise rejects with an authentication error carrying this challenge error code */
export const expectAuthError = async (promise: Promise<unknown>, code: string): Promise<void> => {
	const error = await promise.then(
		(value) => assert.fail(`expected ${code}, resolved with ${JSON.stringify(value)}`),
		(err: unknown) => err,
	);

	assert(error instanceof AuthRequiredError, `expected an AuthRequiredError, got ${String(error)}`);
	expect(new Headers(error.headers).get('www-authenticate')).toBe(`Bearer error="${code}"`);
};
