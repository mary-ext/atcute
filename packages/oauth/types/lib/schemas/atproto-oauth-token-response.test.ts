import * as v from 'valibot';
import { expect, it } from 'vitest';

import { atprotoOAuthTokenResponseSchema } from './atproto-oauth-token-response.ts';

const response = {
	access_token: 'access-1',
	token_type: 'DPoP',
	sub: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
	scope: 'atproto',
};

it('accepts an atproto token response', () => {
	expect(v.safeParse(atprotoOAuthTokenResponseSchema, response).success).toBe(true);
});

it.each([
	['an id_token', { id_token: 'eyJ...' }],
	['another token type', { token_type: 'Bearer' }],
	['a subject that is not a DID', { sub: 'alice' }],
	['no subject', { sub: undefined }],
	['a scope without atproto', { scope: 'transition:generic' }],
])('rejects %s', (_name, edit) => {
	expect(v.safeParse(atprotoOAuthTokenResponseSchema, { ...response, ...edit }).success).toBe(false);
});
