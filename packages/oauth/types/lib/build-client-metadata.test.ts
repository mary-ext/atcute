import { describe, expect, it } from 'vitest';

import { buildPublicClientMetadata } from './build-client-metadata.ts';

describe('buildPublicClientMetadata', () => {
	it('encodes spaces in loopback client_id as %20 instead of +', () => {
		const metadata = buildPublicClientMetadata({
			redirect_uris: ['http://127.0.0.1/callback'],
			scope: 'atproto transition:generic',
		});

		expect(metadata.client_id).toContain('scope=atproto%20transition%3Ageneric');
		expect(metadata.client_id).not.toContain('+');
	});
});
