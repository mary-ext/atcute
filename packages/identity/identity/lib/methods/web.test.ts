import { describe, expect, it } from 'vitest';

import { normalizeWebDid, webDidToDocumentUrl } from './web.ts';

describe('normalizeWebDid', () => {
	it('lowercases the host', () => {
		expect(normalizeWebDid('did:web:Example.COM')).toBe('did:web:example.com');
	});

	it('preserves a percent-encoded port in the host', () => {
		expect(normalizeWebDid('did:web:localhost%3A3000')).toBe('did:web:localhost%3A3000');
	});

	it('leaves path segments verbatim, including their casing', () => {
		expect(normalizeWebDid('did:web:Example.com:Path:Sub')).toBe('did:web:example.com:Path:Sub');
	});

	it('does not split a percent-encoded colon inside a path segment', () => {
		expect(normalizeWebDid('did:web:Example.com:us%3Aer')).toBe('did:web:example.com:us%3Aer');
	});
});

describe('webDidToDocumentUrl', () => {
	it.each([
		['did:web:example.com', 'https://example.com/.well-known/did.json'],
		['did:web:example.com%3A8443', 'https://example.com:8443/.well-known/did.json'],
		['did:web:example.com:users:alice', 'https://example.com/users/alice/did.json'],
		['did:web:localhost%3a3000', 'http://localhost:3000/.well-known/did.json'],
	] as const)('converts %s', (did, expected) => {
		expect(webDidToDocumentUrl(did).href).toBe(expected);
	});

	it('keeps percent-encoded delimiters in path segments encoded', () => {
		expect(webDidToDocumentUrl('did:web:example.com:a%2Fb%3Fc%23d').href).toBe(
			'https://example.com/a%2Fb%3Fc%23d/did.json',
		);
	});

	it.each([
		'did:web:example.com%2Fpath%3F',
		'did:web:user%40example.com',
		'did:web:example.com%23',
		'did:web:example.com%3Aport',
		'did:web:',
	] as const)('rejects invalid host in %s', (did) => {
		expect(() => webDidToDocumentUrl(did)).toThrow(TypeError);
	});

	it.each(['did:web:example.com:a:..', 'did:web:example.com:a:%2e%2E', 'did:web:example.com:.'] as const)(
		'rejects dot segments in %s',
		(did) => {
			expect(() => webDidToDocumentUrl(did)).toThrow(TypeError);
		},
	);
});
