import { parseDidKey } from '@atcute/crypto';
import type { Did } from '@atcute/lexicons/syntax';
import { verifySpaceCredential } from '@atcute/space/credential';

import { beforeEach, expect, it, vi } from 'vitest';

import { type FakeAuthority, SPACE, createAuthority } from './_test-util/authority.ts';
import { type SpaceCredential, authorizeSpaceSync, credentialHeaders } from './credentials.ts';

const AUDIENCE: Did = 'did:web:appview-a.example.com';
const OTHER_AUDIENCE: Did = 'did:web:appview-b.example.com';

let authority: FakeAuthority;
let credential: SpaceCredential;

beforeEach(async () => {
	authority = await createAuthority();
	credential = await authorizeSpaceSync(SPACE, {
		didResolver: authority.didResolver,
		fetch: authority.fetch,
	});
});

it('presents the credential to an audience', async () => {
	const authorityKey = parseDidKey(await authority.keypair.exportPublicKey('did'));
	const verified = await verifySpaceCredential(await credentialHeaders(credential, AUDIENCE), {
		audience: AUDIENCE,
		space: SPACE,
		getSigningKey: () => authorityKey,
	});

	expect(verified).toMatchObject({ space: SPACE, audience: AUDIENCE });
});

it('signs once per audience', async () => {
	const sign = vi.spyOn(credential.keypair, 'sign');

	const headers = await credentialHeaders(credential, AUDIENCE);
	const expected = { ...headers };
	// what's handed out is up to the caller to change
	headers['x-extra'] = '1';

	await expect(credentialHeaders(credential, AUDIENCE)).resolves.toEqual(expected);
	expect(sign).toHaveBeenCalledTimes(1);

	const other = await credentialHeaders(credential, OTHER_AUDIENCE);
	expect(other['atproto-space-audience']).toBe(OTHER_AUDIENCE);
	expect(sign).toHaveBeenCalledTimes(2);
});

it('signs again after failing to', async () => {
	vi.spyOn(credential.keypair, 'sign').mockRejectedValueOnce(new Error('transient failure'));

	await expect(credentialHeaders(credential, AUDIENCE)).rejects.toThrow('transient failure');
	await expect(credentialHeaders(credential, AUDIENCE)).resolves.toBeTruthy();
});

it('rejects audiences which are not DIDs', async () => {
	await expect(credentialHeaders(credential, 'did:bad:not valid')).rejects.toThrow(TypeError);
});
