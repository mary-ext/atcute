import * as CBOR from '@atcute/cbor';
import type { Did, SpaceRef, Tid } from '@atcute/lexicons/syntax';

import { describe, expect, it } from 'vitest';

import { SpaceNotifyVerifier } from './notify.ts';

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
