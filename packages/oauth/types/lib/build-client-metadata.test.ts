import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { buildPublicClientMetadata } from './build-client-metadata.ts';
import { atprotoOAuthTokenResponseSchema } from './schemas/atproto-oauth-token-response.ts';

describe('buildPublicClientMetadata', () => {
	it('encodes spaces in loopback client_id as %20 instead of +', () => {
		const metadata = buildPublicClientMetadata({
			redirect_uris: ['http://127.0.0.1/callback'],
			scope: 'atproto transition:generic',
		});

		expect(metadata.client_id).toContain('scope=atproto%20transition%3Ageneric');
		expect(metadata.client_id).not.toContain('+');
	});
});

describe('atprotoOAuthTokenResponseSchema', () => {
	const base = {
		access_token: 'access-1',
		token_type: 'DPoP',
		sub: 'did:plc:ewvi7nxzyoun6zhxrhs64oiz',
		scope: 'atproto',
	};

	it('accepts a valid atproto token response', () => {
		expect(v.safeParse(atprotoOAuthTokenResponseSchema, base).success).toBe(true);
	});

	it('rejects responses containing id_token', () => {
		expect(v.safeParse(atprotoOAuthTokenResponseSchema, { ...base, id_token: 'eyJ...' }).success).toBe(false);
	});
});
