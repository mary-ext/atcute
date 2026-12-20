import { isAtprotoDid } from '@atcute/identity';
import type { Did } from '@atcute/lexicons/syntax';

import * as v from 'valibot';

import { atprotoOAuthScopeSchema } from './atproto-oauth-scope.ts';
import { oauthAuthorizationDetailsSchema } from './oauth-authorization-details.ts';

export const atprotoOAuthTokenResponseSchema = v.pipe(
	v.looseObject({
		access_token: v.string(),
		token_type: v.literal('DPoP'),
		sub: v.custom<Did>(isAtprotoDid, `must be a did:plc or did:web`),
		scope: atprotoOAuthScopeSchema,
		refresh_token: v.optional(v.string()),
		expires_in: v.optional(v.number()),
		// https://datatracker.ietf.org/doc/html/rfc9396#name-enriched-authorization-deta
		authorization_details: v.optional(oauthAuthorizationDetailsSchema),
	}),
	// OpenID is not compatible with atproto identities
	v.check((input) => !('id_token' in input), `id_token is not supported in atproto OAuth`),
);

export type AtprotoOAuthTokenResponse = v.InferOutput<typeof atprotoOAuthTokenResponseSchema>;
