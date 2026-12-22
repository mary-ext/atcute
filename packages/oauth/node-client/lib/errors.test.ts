import { expect, it } from 'vitest';

import {
	AuthMethodUnsatisfiableError,
	OAuthResponseError,
	TokenInvalidError,
	TokenRefreshError,
	TokenRevokedError,
	isSessionInvalidError,
} from './errors.ts';

const responseError = (status: number, error: string): OAuthResponseError => {
	return new OAuthResponseError(new Response(null, { status }), error);
};

it.each<[name: string, err: unknown, expected: boolean]>([
	['TokenRefreshError', new TokenRefreshError('did:web:example.com', 'revoked'), true],
	['TokenRevokedError', new TokenRevokedError('did:web:example.com'), true],
	['TokenInvalidError', new TokenInvalidError('did:web:example.com'), true],
	['AuthMethodUnsatisfiableError', new AuthMethodUnsatisfiableError('missing key'), true],
	['invalid_grant', responseError(400, 'invalid_grant'), true],
	['invalid_client', responseError(400, 'invalid_client'), true],
	['server_error', responseError(500, 'server_error'), false],
	['a network failure', new TypeError('fetch failed'), false],
	['a non-error', undefined, false],
])('isSessionInvalidError() on %s', (_name, err, expected) => {
	expect(isSessionInvalidError(err)).toBe(expected);
});
