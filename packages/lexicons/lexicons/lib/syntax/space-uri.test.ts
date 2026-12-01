import { describe, expect, it } from 'vitest';

import {
	formatSpaceRecordUri,
	formatSpaceRef,
	isSpaceRecordUri,
	isSpaceRef,
	isSpaceResourceUri,
	parseSpaceRecordUri,
	parseSpaceRef,
	parseSpaceResourceUri,
} from './space-uri.ts';

const SPACE = 'at:space/did:plc:asdf123/com.example.group/default';
const RECORD = `${SPACE}/did:plc:user1/com.atproto.feed.post/abc123`;

describe('spaceRef validation', () => {
	it('validates space-ref', () => {
		const validCases = [
			SPACE,
			'at:space/did:web:example.com/app.bsky.drafts/self',
			`at:space/did:plc:asdf123/com.example.group/${'o'.repeat(512)}`,
			'at:space/did:plc:asdf123/com.example.group/3jzfcijpj2z2a',
			'at:space/did:plc:asdf123/com.example.group/a_b:c-d~e.f',
		];

		for (const str of validCases) {
			expect(isSpaceRef(str), str).toBe(true);
			expect(() => parseSpaceRef(str), str).not.toThrow();
		}

		const invalidCases = [
			'',
			'at:space',
			'at:space/',
			'at:space/did:plc:asdf123',
			'at:space/did:plc:asdf123/com.example.group',
			'at:space/did:plc:asdf123/com.example.group/',
			// handles are forbidden
			'at:space/user.bsky.social/com.example.group/default',
			// empty segment
			'at:space//did:plc:asdf123/com.example.group/default',
			// invalid spaceType / skey
			'at:space/did:plc:asdf123/short/default',
			'at:space/did:plc:asdf123/com.example.group/.',
			'at:space/did:plc:asdf123/com.example.group/..',
			`at:space/did:plc:asdf123/com.example.group/${'o'.repeat(513)}`,
			// trailing slash, query, fragment not allowed on space-ref
			`${SPACE}/`,
			`${SPACE}?foo=bar`,
			`${SPACE}#`,
			`${SPACE}#/frag`,
			// space record URI is not a space-ref
			RECORD,
			// legacy at://.../space/... is rejected
			'at://did:plc:asdf123/space/com.example.group/default',
			'at://did:plc:asdf123/com.example.group/default',
		];

		for (const str of invalidCases) {
			expect(isSpaceRef(str), str).toBe(false);
			expect(() => parseSpaceRef(str), str).toThrow(SyntaxError);
		}

		expect(isSpaceRef(null)).toBe(false);
	});

	it('parses and formats space-ref', () => {
		const parsed = parseSpaceRef(SPACE);

		expect(parsed).toEqual({
			spaceDid: 'did:plc:asdf123',
			spaceType: 'com.example.group',
			skey: 'default',
		});

		expect(formatSpaceRef(parsed.spaceDid, parsed.spaceType, parsed.skey)).toBe(SPACE);
	});
});

describe('spaceRecordUri validation', () => {
	it('validates space record URI', () => {
		const validCases = [
			RECORD,
			'at:space/did:web:example.com/app.bsky.drafts/self/did:plc:user1/app.bsky.feed.post/3jzfcijpj2z2a',
		];

		for (const str of validCases) {
			expect(isSpaceRecordUri(str), str).toBe(true);
			expect(() => parseSpaceRecordUri(str), str).not.toThrow();
		}

		const invalidCases = [
			'',
			SPACE,
			`${SPACE}/did:plc:user1`,
			`${SPACE}/did:plc:user1/com.atproto.feed.post`,
			`${SPACE}/did:plc:user1/com.atproto.feed.post/`,
			`${SPACE}/user.bsky.social/com.atproto.feed.post/abc123`,
			`${SPACE}/did:plc:user1/short/abc123`,
			`${SPACE}/did:plc:user1/com.atproto.feed.post/..`,
			`${RECORD}/extra`,
			`${RECORD}/`,
			`${RECORD}?foo=bar`,
			`${RECORD}#/frag`,
			'at://did:plc:asdf123/com.atproto.feed.post/abc123',
		];

		for (const str of invalidCases) {
			expect(isSpaceRecordUri(str), str).toBe(false);
			expect(() => parseSpaceRecordUri(str), str).toThrow(SyntaxError);
		}

		expect(isSpaceRecordUri(null)).toBe(false);
	});

	it('parses and formats space record URI', () => {
		const parsed = parseSpaceRecordUri(RECORD);

		expect(parsed).toEqual({
			spaceDid: 'did:plc:asdf123',
			spaceType: 'com.example.group',
			skey: 'default',
			repo: 'did:plc:user1',
			collection: 'com.atproto.feed.post',
			rkey: 'abc123',
		});

		expect(formatSpaceRecordUri(SPACE, parsed.repo, parsed.collection, parsed.rkey)).toBe(RECORD);
		expect(
			formatSpaceRecordUri(
				{ spaceDid: parsed.spaceDid, spaceType: parsed.spaceType, skey: parsed.skey },
				parsed.repo,
				parsed.collection,
				parsed.rkey,
			),
		).toBe(RECORD);
	});
});

describe('spaceResourceUri validation', () => {
	it('validates and parses space resource URIs', () => {
		expect(isSpaceResourceUri(SPACE)).toBe(true);
		expect(isSpaceResourceUri(`${SPACE}#/frag`)).toBe(true);
		expect(isSpaceResourceUri(RECORD)).toBe(true);
		expect(isSpaceResourceUri(`${RECORD}#/frag`)).toBe(true);

		expect(isSpaceResourceUri('at://did:plc:asdf123/com.atproto.feed.post/abc123')).toBe(false);
		expect(isSpaceResourceUri(`${SPACE}#`)).toBe(false);
		expect(isSpaceResourceUri(`${SPACE}/did:plc:user1`)).toBe(false);
		expect(isSpaceResourceUri(null)).toBe(false);

		expect(parseSpaceResourceUri(SPACE)).toEqual({
			type: 'space',
			spaceDid: 'did:plc:asdf123',
			spaceType: 'com.example.group',
			skey: 'default',
			repo: undefined,
			collection: undefined,
			rkey: undefined,
			fragment: undefined,
		});

		expect(parseSpaceResourceUri(`${RECORD}#/frag`)).toEqual({
			type: 'space',
			spaceDid: 'did:plc:asdf123',
			spaceType: 'com.example.group',
			skey: 'default',
			repo: 'did:plc:user1',
			collection: 'com.atproto.feed.post',
			rkey: 'abc123',
			fragment: '/frag',
		});

		expect(() => parseSpaceResourceUri('at://did:plc:asdf123/com.atproto.feed.post/abc123')).toThrow(
			SyntaxError,
		);
	});
});
