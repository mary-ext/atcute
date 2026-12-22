import { describe, expect, it } from 'vitest';

import { readVectors, testSyntax } from '../_test-util/syntax.ts';

import {
	isCanonicalResourceUri,
	isPublicResourceUri,
	isResourceUri,
	parseCanonicalResourceUri,
	parsePublicResourceUri,
	parseResourceUri,
} from './at-uri.ts';

const RECORD = 'at://did:plc:asdf123/com.atproto.feed.post/record';
const SPACE = 'at:space/did:plc:asdf123/com.example.group/default';

describe('parseResourceUri()', () => {
	testSyntax({
		is: isResourceUri,
		parse: parseResourceUri,
		valid: [
			...readVectors('aturi_syntax_valid'),
			// the structural part is bounded, but the fragment may run up to the 8 KB overall limit
			`${RECORD}#/${'o'.repeat(4000)}`,
			// fragments may carry percent-escapes that decode to UTF-8
			`${RECORD}#/frag%20ment`,
			`${RECORD}#/caf%C3%A9`,
			`${RECORD}#/%f0%9f%98%80`,
			`${SPACE}#/caf%C3%A9`,
			SPACE,
			`${SPACE}#/frag`,
			`${SPACE}/did:plc:user1/com.atproto.feed.post/abc123`,
			`${SPACE}/did:plc:user1/com.atproto.feed.post/abc123#/frag`,
		],
		invalid: [
			...readVectors('aturi_syntax_invalid'),
			'at://did::',
			`${RECORD}#/${'o'.repeat(8200)}`,
			// fragments are JSON pointers that get percent-decoded; a backslash isn't a URI character, and an
			// escape that fails to decode is rejected
			`${RECORD}#/f\\ag`,
			`${RECORD}#/frag%zz`,
			`${RECORD}#/frag%2`,
			`${RECORD}#/frag%`,
			`${RECORD}#/frag%FF`,
			`${RECORD}#/frag%C3`,
			`${RECORD}#/frag%C3x%A9`,
			// overlong, surrogate, past U+10FFFF
			`${RECORD}#/%C0%AF`,
			`${RECORD}#/%ED%A0%80`,
			`${RECORD}#/%F4%90%80%80`,
			`${SPACE}#/f\\ag`,
			`${SPACE}#/frag%zz`,
			'at:space',
			'at:space/did:plc:asdf123',
			`${SPACE}/`,
			`${SPACE}?foo=bar`,
			`${SPACE}#`,
			`${SPACE}/did:plc:user1`,
			// legacy form
			'at://did:plc:asdf123/space/com.example.group/default',
		],
	});

	it('parses valid at-uris', () => {
		const result = parseResourceUri(RECORD);

		expect(result).toEqual({
			type: 'public',
			repo: 'did:plc:asdf123',
			collection: 'com.atproto.feed.post',
			rkey: 'record',
			fragment: undefined,
		});
	});

	it('parses at-uri with fragment', () => {
		const result = parseResourceUri(`${RECORD}#/fragment`);

		expect(result).toEqual({
			type: 'public',
			repo: 'did:plc:asdf123',
			collection: 'com.atproto.feed.post',
			rkey: 'record',
			fragment: '/fragment',
		});
	});

	it('parses space at-uris', () => {
		expect(parseResourceUri(SPACE)).toEqual({
			type: 'space',
			spaceDid: 'did:plc:asdf123',
			spaceType: 'com.example.group',
			skey: 'default',
			repo: undefined,
			collection: undefined,
			rkey: undefined,
			fragment: undefined,
		});

		expect(parseResourceUri(`${SPACE}/did:plc:user1/com.atproto.feed.post/abc123#/frag`)).toEqual({
			type: 'space',
			spaceDid: 'did:plc:asdf123',
			spaceType: 'com.example.group',
			skey: 'default',
			repo: 'did:plc:user1',
			collection: 'com.atproto.feed.post',
			rkey: 'abc123',
			fragment: '/frag',
		});
	});

	it('distinguishes public at-uris from space at-uris', () => {
		expect(isPublicResourceUri(RECORD)).toBe(true);
		expect(isPublicResourceUri(SPACE)).toBe(false);

		expect(parsePublicResourceUri(RECORD)).toEqual(parseResourceUri(RECORD));
		expect(() => parsePublicResourceUri(SPACE)).toThrow(SyntaxError);
	});

	it('names the invalid at-uri', () => {
		expect(() => parseResourceUri('invalid-uri')).toThrowErrorMatchingInlineSnapshot(
			`[SyntaxError: invalid at-uri: invalid-uri]`,
		);
	});
});

describe('parseCanonicalResourceUri()', () => {
	testSyntax({
		is: isCanonicalResourceUri,
		parse: parseCanonicalResourceUri,
		valid: [RECORD, 'at://did:web:example.com/com.example.test/key123'],
		invalid: [
			'invalid',
			// handle instead of DID
			'at://user.bsky.social/com.atproto.feed.post/record',
			// missing collection and rkey
			'at://did:plc:asdf123/com.atproto.feed.post',
			'at://did:plc:asdf123',
			// fragments are not canonical
			`${RECORD}#`,
			`${RECORD}#/frag`,
			`${RECORD}#bad`,
		],
	});

	it('parses valid canonical at-uris', () => {
		const result = parseCanonicalResourceUri(RECORD);

		expect(result).toEqual({
			repo: 'did:plc:asdf123',
			collection: 'com.atproto.feed.post',
			rkey: 'record',
		});
	});

	it('returns error for invalid canonical at-uri', () => {
		expect(() => {
			return parseCanonicalResourceUri('at://user.bsky.social/com.atproto.feed.post/record');
		}).toThrowErrorMatchingInlineSnapshot(
			`[SyntaxError: invalid repo in canonical-at-uri: user.bsky.social]`,
		);
	});
});
