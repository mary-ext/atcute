import { Keyset } from '@atcute/oauth-keyset';

import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { buildClientMetadata, buildPublicClientMetadata } from './build-client-metadata.ts';
import { atprotoOAuthTokenResponseSchema } from './schemas/atproto-oauth-token-response.ts';

const makeEcKey = (
	kid: string,
	extra?: { nbf?: number; exp?: number; revoked?: { revoked_at: number } },
) => ({
	kty: 'EC' as const,
	crv: 'P-256' as const,
	x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
	y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
	d: 'jpsQnnGQmL-YBIffH1BSy6-_DoR3r6H3f4vN7d9x8Y0',
	alg: 'ES256' as const,
	kid,
	...extra,
});

describe('buildClientMetadata', () => {
	const base = {
		client_id: 'https://app.example.com/oauth-client-metadata.json',
		redirect_uris: ['https://app.example.com/oauth/callback'],
		scope: 'atproto',
	};

	it('defaults application_type to web and allows native override', () => {
		const keyset = new Keyset([makeEcKey('main')]);

		expect(buildClientMetadata(base, keyset).application_type).toBe('web');
		expect(buildClientMetadata({ ...base, application_type: 'native' }, keyset).application_type).toBe(
			'native',
		);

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
