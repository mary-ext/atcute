import { Keyset } from '@atcute/oauth-keyset';

import { describe, expect, it } from 'vitest';

import { buildClientMetadata, buildPublicClientMetadata } from './build-client-metadata.ts';

const makeEcKey = (kid: string, extra?: { revoked?: { revoked_at: number }; exp?: number }) => ({
	kty: 'EC' as const,
	crv: 'P-256' as const,
	x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
	y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
	d: 'jpsQnnGQmL-YBIffH1BSy6-_DoR3r6H3f4vN7d9x8Y0',
	alg: 'ES256' as const,
	kid,
	...extra,
});

const discoverable = {
	client_id: 'https://app.example.com/oauth-client-metadata.json',
	redirect_uris: ['https://app.example.com/oauth/callback'],
	scope: 'atproto',
};

describe('buildClientMetadata()', () => {
	const revoked = { revoked_at: 1_700_000_000 };

	it('fills in what atproto requires of confidential clients', () => {
		const keyset = new Keyset([makeEcKey('main')]);

		expect(buildClientMetadata({ ...discoverable, scope: ['atproto', 'blob:*/*'] }, keyset)).toMatchObject({
			...discoverable,
			scope: 'atproto blob:*/*',
			application_type: 'web',
			response_types: ['code'],
			grant_types: ['authorization_code', 'refresh_token'],
			token_endpoint_auth_method: 'private_key_jwt',
			token_endpoint_auth_signing_alg: 'ES256',
			dpop_bound_access_tokens: true,
			jwks: { keys: [{ kid: 'main' }] },
		});
	});

	it('leaves the application type and the location of the keys up to the client', () => {
		const metadata = buildClientMetadata(
			{ ...discoverable, application_type: 'native', jwks_uri: 'https://app.example.com/jwks.json' },
			new Keyset([makeEcKey('main')]),
		);

		expect(metadata).toMatchObject({
			application_type: 'native',
			jwks_uri: 'https://app.example.com/jwks.json',
		});
		expect(metadata.jwks).toBeUndefined();
	});

	it('keeps publishing retired keys', () => {
		const keyset = new Keyset([
			makeEcKey('revoked', { revoked }),
			makeEcKey('expired', { exp: 1 }),
			makeEcKey('new'),
		]);

		const { jwks } = buildClientMetadata(discoverable, keyset);
		expect(jwks?.keys.map((key) => key.kid)).toEqual(['revoked', 'expired', 'new']);
		for (const key of jwks!.keys) {
			expect(key).not.toHaveProperty('d');
		}
	});

	it.each([
		['is revoked', makeEcKey('old', { revoked })],
		['does not support ES256', { ...makeEcKey('es384'), crv: 'P-384' as const, alg: 'ES384' as const }],
	])('rejects a keyset whose only key %s', (_name, key) => {
		expect(() => buildClientMetadata(discoverable, new Keyset([key]))).toThrow(
			'requires at least one "ES256" signing key',
		);
	});
});

describe('buildPublicClientMetadata()', () => {
	it('describes loopback clients within their client_id', () => {
		const redirect_uris = ['http://127.0.0.1/callback', 'http://[::1]/callback'];
		const metadata = buildPublicClientMetadata({ redirect_uris, scope: 'atproto transition:generic' });

		expect(metadata).toMatchObject({ application_type: 'native', token_endpoint_auth_method: 'none' });

		const { origin, searchParams } = new URL(metadata.client_id!);
		expect(origin).toBe('http://localhost');
		expect(searchParams.get('scope')).toBe('atproto transition:generic');
		expect(searchParams.getAll('redirect_uri')).toEqual(redirect_uris);
		// not every server decodes `+` as a space
		expect(metadata.client_id).toContain('scope=atproto%20transition%3Ageneric');
	});

	it('leaves out the default scope of loopback clients', () => {
		const { client_id } = buildPublicClientMetadata({
			redirect_uris: ['http://127.0.0.1/callback'],
			scope: 'atproto',
		});

		expect(new URL(client_id!).searchParams.has('scope')).toBe(false);
	});

	it('keeps the client_id of discoverable clients', () => {
		expect(buildPublicClientMetadata(discoverable)).toMatchObject({
			...discoverable,
			application_type: 'web',
			token_endpoint_auth_method: 'none',
			dpop_bound_access_tokens: true,
		});
	});

	it.each([
		[
			'a redirect URI that is not loopback',
			{ redirect_uris: ['https://app.example.com/cb'], scope: 'atproto' },
		],
		['no redirect URI', { redirect_uris: [], scope: 'atproto' }],
		[
			'a scope without atproto',
			{ redirect_uris: ['http://127.0.0.1/callback'], scope: 'transition:generic' },
		],
	])('rejects a loopback client with %s', (_name, metadata) => {
		expect(() => buildPublicClientMetadata(metadata)).toThrow();
	});
});
