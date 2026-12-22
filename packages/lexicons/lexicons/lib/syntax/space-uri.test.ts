import { describe, expect, it } from 'vitest';

import { testSyntax } from '../_test-util/syntax.ts';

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

describe('parseSpaceRef()', () => {
	testSyntax({
		is: isSpaceRef,
		parse: parseSpaceRef,
		valid: [
			SPACE,
			'at:space/did:web:example.com/app.bsky.drafts/self',
			`at:space/did:plc:asdf123/com.example.group/${'o'.repeat(512)}`,
			'at:space/did:plc:asdf123/com.example.group/3jzfcijpj2z2a',
			'at:space/did:plc:asdf123/com.example.group/a_b:c-d~e.f',
		],
		invalid: [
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
		],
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

describe('parseSpaceRecordUri()', () => {
	testSyntax({
		is: isSpaceRecordUri,
		parse: parseSpaceRecordUri,
		valid: [
			RECORD,
			'at:space/did:web:example.com/app.bsky.drafts/self/did:plc:user1/app.bsky.feed.post/3jzfcijpj2z2a',
		],
		invalid: [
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
		],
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

describe('parseSpaceResourceUri()', () => {
	testSyntax({
		is: isSpaceResourceUri,
		parse: parseSpaceResourceUri,
		valid: [SPACE, `${SPACE}#/frag`, RECORD, `${RECORD}#/frag`],
		invalid: [
			'at://did:plc:asdf123/com.atproto.feed.post/abc123',
			'at:space',
			'at:space/did:plc:asdf123',
			'at:space/did:plc:asdf123/com.example.group',
			'at:space/did:plc:asdf123/short/default',
			'at:space/user.bsky.social/com.example.group/default',
			'at:space//did:plc:asdf123/com.example.group/default',
			'at:space/did:plc:asdf123/com.example.group/..',
			`${SPACE}/`,
			`${SPACE}?foo=bar`,
			`${SPACE}#`,
			`${SPACE}/did:plc:user1`,
			`${SPACE}/did:plc:user1/com.atproto.feed.post`,
			`${SPACE}/user.bsky.social/com.atproto.feed.post/abc123`,
			`${RECORD}/extra`,
		],
	});

	it('parses space references and records', () => {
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
	});
});
