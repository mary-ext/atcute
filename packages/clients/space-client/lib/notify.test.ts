import { createHmac } from 'node:crypto';

import * as CBOR from '@atcute/cbor';
import type { Did, SpaceRef, Tid } from '@atcute/lexicons/syntax';
import { encodeUtf8 } from '@atcute/uint8array';

import { describe, expect, it } from 'vitest';

import { SpaceNotifyVerifier, createHmacNotifyTokenProvider } from './notify.ts';

const SPACE: SpaceRef = 'at:space/did:example:authority/com.example.forum/general';
const OTHER_SPACE: SpaceRef = 'at:space/did:example:authority/com.example.forum/other';
const REPO: Did = 'did:example:alice';
const REV_1: Tid = '3kbcq3p7ad42b';
const REV_2: Tid = '3kbcq3p7ad42c';
const TOKEN = 'notify-secret-token-123';

const verifier = new SpaceNotifyVerifier({
	getToken: (space) => (space === SPACE ? TOKEN : undefined),
});

describe('SpaceNotifyVerifier', () => {
	it('verifies confirmRegistration and rejects bad inputs, unknown spaces, and wrong tokens', async () => {
		expect(
			await verifier.confirmRegistration({
				space: SPACE,
				token: TOKEN,
				challenge: 'abc123',
			}),
		).toEqual({
			ok: true,
			value: { space: SPACE, challenge: 'abc123' },
		});

		expect(
			await verifier.confirmRegistration({ space: 'not-a-space', token: TOKEN, challenge: 'a' }),
		).toMatchObject({
			ok: false,
			reason: 'invalid_input',
		});

		expect(
			await verifier.confirmRegistration({ space: OTHER_SPACE, token: TOKEN, challenge: 'a' }),
		).toMatchObject({
			ok: false,
			reason: 'unknown_space',
		});

		expect(
			await verifier.confirmRegistration({ space: SPACE, token: 'wrong', challenge: 'a' }),
		).toMatchObject({
			ok: false,
			reason: 'invalid_token',
		});
	});

	it('verifies and decodes all four notifySpaceUpdate event variants', async () => {
		const digest = new Uint8Array(32).fill(7);

		const writeRes = await verifier.verifyUpdate({
			space: SPACE,
			token: TOKEN,
			update: {
				$type: 'com.atproto.space.defs#repoWrite',
				repo: REPO,
				repoRev: REV_1,
				data: { $bytes: CBOR.toBytes(digest).$bytes },
				spaceRev: REV_2,
				prevSpaceRev: REV_1,
			},
		});
		expect(writeRes).toEqual({
			ok: true,
			value: {
				type: 'repo_write',
				space: SPACE,
				repo: REPO,
				repoRev: REV_1,
				data: digest,
				spaceRev: REV_2,
				prevSpaceRev: REV_1,
			},
		});

		const removedRes = await verifier.verifyUpdate({
			space: SPACE,
			token: TOKEN,
			update: {
				$type: 'com.atproto.space.defs#repoRemoved',
				repo: REPO,
				spaceRev: REV_2,
			},
		});
		expect(removedRes).toEqual({
			ok: true,
			value: {
				type: 'repo_removed',
				space: SPACE,
				repo: REPO,
				spaceRev: REV_2,
			},
		});

		const expiredRes = await verifier.verifyUpdate({
			space: SPACE,
			token: TOKEN,
			update: {
				$type: 'com.atproto.space.notifySpaceUpdate#registrationExpired',
				spaceRev: REV_2,
			},
		});
		expect(expiredRes).toEqual({
			ok: true,
			value: {
				type: 'registration_expired',
				space: SPACE,
				spaceRev: REV_2,
			},
		});

		const deletedRes = await verifier.verifyUpdate({
			space: SPACE,
			token: TOKEN,
			update: {
				$type: 'com.atproto.space.notifySpaceUpdate#spaceDeleted',
			},
		});
		expect(deletedRes).toEqual({
			ok: true,
			value: {
				type: 'space_deleted',
				space: SPACE,
			},
		});
	});

	it('rejects malformed or unauthorized updates', async () => {
		expect(await verifier.verifyUpdate(null)).toMatchObject({ ok: false, reason: 'invalid_input' });
		expect(
			await verifier.verifyUpdate({
				space: SPACE,
				token: 'wrong',
				update: { $type: 'com.atproto.space.notifySpaceUpdate#spaceDeleted' },
			}),
		).toMatchObject({ ok: false, reason: 'invalid_token' });
	});
});

describe('createHmacNotifyTokenProvider', () => {
	const SECRET_STRING = 'super-secret-notify-key-with-plenty-of-entropy';
	const SECRET_BYTES = encodeUtf8(SECRET_STRING);

	it('derives deterministic per-space HMAC-SHA256 base64url tokens', async () => {
		const expected = createHmac('sha256', SECRET_STRING)
			.update(`atproto-space-notify:${SPACE}`)
			.digest('base64url');

		const fromString = createHmacNotifyTokenProvider(SECRET_STRING);
		const fromBytes = createHmacNotifyTokenProvider(SECRET_BYTES);
		const otherSecret = createHmacNotifyTokenProvider('different-secret');

		const token = await fromString(SPACE);
		expect(token).toBe(expected);
		expect(token).toHaveLength(43);
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await fromBytes(SPACE)).toBe(token);
		expect(await fromString(OTHER_SPACE)).not.toBe(token);
		expect(await otherSecret(SPACE)).not.toBe(token);
	});

	it('validates secret and space ref inputs', async () => {
		expect(() => createHmacNotifyTokenProvider('')).toThrow(TypeError);
		expect(() => createHmacNotifyTokenProvider(new Uint8Array())).toThrow(TypeError);

		const getToken = createHmacNotifyTokenProvider(SECRET_STRING);
		// @ts-expect-error testing invalid space ref
		await expect(getToken('not-a-space')).rejects.toThrow(TypeError);
	});

	it('plugs into SpaceNotifyVerifier and isolates mutated secret buffers', async () => {
		const mutableSecret = SECRET_BYTES.slice();
		const getToken = createHmacNotifyTokenProvider(mutableSecret);
		// mutating caller buffer after creation must not affect derivation
		mutableSecret.fill(0);

		const hmacVerifier = new SpaceNotifyVerifier({ getToken });
		const token = await getToken(SPACE);
		const otherToken = await getToken(OTHER_SPACE);

		expect(
			await hmacVerifier.confirmRegistration({
				space: SPACE,
				token,
				challenge: 'c1',
			}),
		).toEqual({
			ok: true,
			value: { space: SPACE, challenge: 'c1' },
		});

		expect(
			await hmacVerifier.confirmRegistration({
				space: SPACE,
				token: otherToken,
				challenge: 'c1',
			}),
		).toMatchObject({
			ok: false,
			reason: 'invalid_token',
		});

		expect(
			await hmacVerifier.verifyUpdate({
				space: SPACE,
				token,
				update: { $type: 'com.atproto.space.notifySpaceUpdate#spaceDeleted' },
			}),
		).toEqual({
			ok: true,
			value: { type: 'space_deleted', space: SPACE },
		});

		// composes cleanly with a known-spaces filter when callers want unknown_space
		const filteredVerifier = new SpaceNotifyVerifier({
			getToken: (space) => (space === SPACE ? getToken(space) : null),
		});
		expect(
			await filteredVerifier.confirmRegistration({
				space: OTHER_SPACE,
				token: otherToken,
				challenge: 'c1',
			}),
		).toMatchObject({
			ok: false,
			reason: 'unknown_space',
		});
	});
});
