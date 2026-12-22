import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { oauthClientIdDiscoverableSchema } from './oauth-client-id-discoverable.ts';
import { oauthIssuerIdentifierSchema } from './oauth-issuer-identifier.ts';
import { oauthRedirectUriSchema } from './oauth-redirect-uri.ts';

describe.each([
	{
		name: 'issuer identifier',
		schema: oauthIssuerIdentifierSchema,
		valid: ['https://auth.example.com', 'https://auth.example.com/tenant', 'http://localhost:2584'],
		// servers compare issuers as strings, so there can only be one way to write each
		invalid: [
			['a trailing slash', 'https://auth.example.com/'],
			['a default port', 'https://auth.example.com:443'],
			['uppercase', 'https://AUTH.example.com'],
			['a query', 'https://auth.example.com?a=1'],
			['a fragment', 'https://auth.example.com#a'],
			['credentials', 'https://user:pass@auth.example.com'],
			['plain http', 'http://auth.example.com'],
			['another protocol', 'ftp://auth.example.com'],
			['a loopback host over https', 'https://localhost'],
		],
	},
	{
		name: 'discoverable client ID',
		schema: oauthClientIdDiscoverableSchema,
		valid: ['https://app.example.com/client.json', 'https://app.example.com/client.json?v=1'],
		invalid: [
			['no path', 'https://app.example.com/'],
			['a trailing slash', 'https://app.example.com/client/'],
			['path traversal', 'https://app.example.com/a/../client.json'],
			['a fragment', 'https://app.example.com/client.json#a'],
			['credentials', 'https://user@app.example.com/client.json'],
			['an IP address', 'https://192.0.2.1/client.json'],
			['an IPv6 address', 'https://[2001:db8::1]/client.json'],
			['plain http', 'http://app.example.com/client.json'],
			['a local domain', 'https://app.local/client.json'],
		],
	},
	{
		name: 'redirect URI',
		schema: oauthRedirectUriSchema,
		valid: [
			'https://app.example.com/callback',
			'http://127.0.0.1/callback',
			'http://[::1]:8080/callback',
			'com.example.app:/callback',
		],
		invalid: [
			['the localhost name', 'http://localhost/callback'],
			['plain http', 'http://app.example.com/callback'],
			['a private-use scheme without a domain', 'example:/callback'],
			['a private-use scheme with an authority', 'com.example.app://callback'],
			['a private-use scheme of a local domain', 'local.app:/callback'],
			['a dangerous scheme', 'javascript:alert(1)'],
		],
	},
])('$name', ({ schema, valid, invalid }) => {
	it.each(valid)('accepts %s', (input) => {
		expect(v.safeParse(schema, input)).toMatchObject({ success: true, output: input });
	});

	it.each(invalid)('rejects %s: %s', (_name, input) => {
		expect(v.safeParse(schema, input).success).toBe(false);
	});
});
