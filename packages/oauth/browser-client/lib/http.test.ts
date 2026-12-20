import { describe, expect, it } from 'vitest';

import { extractContentType, hasWwwAuthError } from './http.ts';

describe('extractContentType', () => {
	it('returns undefined when content-type is absent', () => {
		expect(extractContentType(new Headers())).toBeUndefined();
	});

	it('normalizes case, whitespace, and strips MIME parameters', () => {
		expect(extractContentType(new Headers({ 'content-type': 'application/json' }))).toBe('application/json');
		expect(extractContentType(new Headers({ 'content-type': 'APPLICATION/JSON; charset=utf-8' }))).toBe(
			'application/json',
		);
		expect(extractContentType(new Headers({ 'content-type': '  Text/Plain ; charset=utf-8 ' }))).toBe(
			'text/plain',
		);
	});
});

describe('hasWwwAuthError', () => {
	it('matches 401 responses with matching scheme and error parameter', () => {
		const res = new Response(null, {
			status: 401,
			headers: { 'www-authenticate': 'DPoP realm="pds", error="use_dpop_nonce", error_description="retry"' },
		});

		expect(hasWwwAuthError(res, ['DPoP '], 'use_dpop_nonce')).toBe(true);
		expect(hasWwwAuthError(res, ['Bearer ', 'DPoP '], 'use_dpop_nonce')).toBe(true);
	});

	it('returns false for non-401 status or missing header', () => {
		const status400 = new Response(null, {
			status: 400,
			headers: { 'www-authenticate': 'DPoP error="use_dpop_nonce"' },
		});
		expect(hasWwwAuthError(status400, ['DPoP '], 'use_dpop_nonce')).toBe(false);

		const noHeader = new Response(null, { status: 401 });
		expect(hasWwwAuthError(noHeader, ['DPoP '], 'use_dpop_nonce')).toBe(false);
	});

	it('returns false when scheme or error code does not match', () => {
		const res = new Response(null, {
			status: 401,
			headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
		});

		expect(hasWwwAuthError(res, ['DPoP '], 'invalid_token')).toBe(false);
		expect(hasWwwAuthError(res, ['Bearer '], 'insufficient_scope')).toBe(false);
		expect(hasWwwAuthError(res, ['Bearer ', 'DPoP '], 'invalid_token')).toBe(true);
	});
});
