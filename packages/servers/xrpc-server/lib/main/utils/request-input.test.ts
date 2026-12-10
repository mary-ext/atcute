import * as v from '@atcute/lexicons/validations';

import { describe, expect, it } from 'vitest';

import { constructMimeValidator, hasRequestBody } from './request-input.ts';

describe('hasRequestBody', () => {
	it('returns false when request.body is null', () => {
		const request = new Request('http://example.com/', { method: 'POST' });
		expect(hasRequestBody(request)).toBe(false);
	});

	it('returns false when a stream body has content-length: 0', () => {
		// Node.js HTTP-to-fetch adapters attach a ReadableStream even on bodiless requests
		const request = new Request('http://example.com/', {
			method: 'POST',
			headers: { 'content-length': '0' },
			body: new Uint8Array(0),
		});

		expect(request.body).not.toBeNull();
		expect(hasRequestBody(request)).toBe(false);
	});

	it('returns true when request has body content', () => {
		const request = new Request('http://example.com/', {
			method: 'POST',
			body: 'hello',
		});

		expect(hasRequestBody(request)).toBe(true);
	});
});

const check = (encoding: string[] | undefined, contentType: string): boolean => {
	const validator = constructMimeValidator({ type: 'blob', encoding });
	if (validator === null) {
		return true;
	}

	const request = new Request('http://example.com/', {
		method: 'POST',
		headers: { 'content-type': contentType },
	});

	return validator(request).ok;
};

describe('constructMimeValidator', () => {
	it('matches exact media types case-insensitively', () => {
		expect(check(['image/png'], 'image/png')).toBe(true);
		expect(check(['image/png'], 'IMAGE/PNG')).toBe(true);
		expect(check(['image/png'], 'Image/Png; charset=binary')).toBe(true);
		expect(check(['image/png'], 'image/jpeg')).toBe(false);

		const jsonValidator = constructMimeValidator({ type: 'lex', schema: v.object({}) });
		expect(
			jsonValidator!(
				new Request('http://example.com/', {
					method: 'POST',
					headers: { 'content-type': 'Application/JSON; charset=utf-8' },
				}),
			).ok,
		).toBe(true);
	});

	it('honors parameters and surrounding whitespace', () => {
		expect(check(['application/json'], 'application/json; charset=utf-8')).toBe(true);
		expect(check(['application/json'], '  application/json  ')).toBe(true);
	});

	it('expands subtype wildcards into a prefix match', () => {
		expect(check(['image/*'], 'image/png')).toBe(true);
		expect(check(['image/*'], 'image/svg+xml')).toBe(true);
		expect(check(['image/*'], 'image/png; charset=binary')).toBe(true);
		expect(check(['image/*'], 'video/mp4')).toBe(false);
		expect(check(['image/*'], 'image/')).toBe(false);
	});

	it('accepts any media type for */*', () => {
		expect(check(['*/*'], 'image/png')).toBe(true);
		expect(check(['*/*'], 'application/octet-stream')).toBe(true);
	});

	it('matches any alternative in the list', () => {
		expect(check(['image/*', 'application/pdf'], 'application/pdf')).toBe(true);
		expect(check(['image/*', 'application/pdf'], 'image/gif')).toBe(true);
		expect(check(['image/*', 'application/pdf'], 'text/plain')).toBe(false);
	});
});
