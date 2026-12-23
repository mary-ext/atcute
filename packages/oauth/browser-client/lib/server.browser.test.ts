import { expect, it } from 'vitest';

import { CLIENT_ID, REDIRECT_URI, TEST_DID, TEST_ISSUER } from './_test-util/harness.ts';
import { configureOAuth } from './config.ts';
import { generateDpopKey } from './crypto.ts';
import { FetchResponseError } from './errors.ts';
import { refreshTokens } from './server.ts';

it('rejects a redirect, which browsers hide the status and headers of', async () => {
	configureOAuth({
		metadata: { client_id: CLIENT_ID, redirect_uri: REDIRECT_URI },
		identityResolver: { resolve: () => Promise.reject(new Error(`unexpected lookup`)) },
		storageName: `atcute-test-${crypto.randomUUID()}`,
	});

	const server = { issuer: TEST_ISSUER, token_endpoint: new URL('/__test/redirect', location.href).href };
	const err = await refreshTokens(server, await generateDpopKey(), TEST_DID, {
		scope: 'atproto',
		type: 'DPoP',
		access: 'a',
		refresh: 'r',
	}).catch((e) => e);

	expect(err).toBeInstanceOf(FetchResponseError);
	expect(err.status).toBe(0);
});
