import { describe, expect, it } from 'vitest';

import { extractDidMethod, isAtprotoAudience, isAtprotoDid } from './did.ts';

describe('isAtprotoDid', () => {
	it('accepts did:plc and did:web', () => {
		expect(isAtprotoDid('did:plc:wkoofae5uytcm7bjncmev6n6')).toBe(true);
		expect(isAtprotoDid('did:web:example.com')).toBe(true);
	});

	it('rejects unsupported methods and non-DIDs', () => {
		expect(isAtprotoDid('did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme')).toBe(false);
		expect(isAtprotoDid('did:web:example.com#svc')).toBe(false);
		expect(isAtprotoDid('not-a-did')).toBe(false);
		expect(isAtprotoDid(null)).toBe(false);
	});
});

describe('isAtprotoAudience', () => {
	it('accepts atproto DIDs with a non-empty fragment', () => {
		expect(isAtprotoAudience('did:web:a.co#f')).toBe(true);
		expect(isAtprotoAudience('did:web:example.com#atproto_pds')).toBe(true);
		expect(isAtprotoAudience('did:plc:wkoofae5uytcm7bjncmev6n6#atproto_labeler')).toBe(true);
	});

	it('rejects bare DIDs, empty fragments, and malformed audiences', () => {
		expect(isAtprotoAudience('did:web:example.com')).toBe(false);
		expect(isAtprotoAudience('did:plc:wkoofae5uytcm7bjncmev6n6')).toBe(false);
		expect(isAtprotoAudience('did:web:example.com#')).toBe(false);
		expect(isAtprotoAudience('did:plc:wkoofae5uytcm7bjncmev6n6#')).toBe(false);
		expect(isAtprotoAudience('did:web:example.com#a#b')).toBe(false);
		expect(isAtprotoAudience('did:web:example.com#has space')).toBe(false);
		expect(isAtprotoAudience('did:example:foo#svc')).toBe(false);
		expect(isAtprotoAudience('')).toBe(false);
		expect(isAtprotoAudience(undefined)).toBe(false);
	});
});

describe('extractDidMethod', () => {
	it('extracts the DID method segment', () => {
		expect(extractDidMethod('did:plc:wkoofae5uytcm7bjncmev6n6')).toBe('plc');
		expect(extractDidMethod('did:web:example.com')).toBe('web');
	});
});
