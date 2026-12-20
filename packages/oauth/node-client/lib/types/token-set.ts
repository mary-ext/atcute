import type { Did } from '@atcute/lexicons';
import type { AtprotoOAuthScope } from '@atcute/oauth-types';

/** token set returned from token operations (exchange, refresh). */
export interface TokenSet {
	/** authorization server issuer */
	iss: string;
	/** user's DID */
	sub: Did;
	/** resource server (PDS) URL */
	aud: string;
	/** granted scope */
	scope: AtprotoOAuthScope;

	/** access token */
	access_token: string;
	/** refresh token (if granted) */
	refresh_token?: string;
	/** token type (always DPoP for atproto) */
	token_type: 'DPoP';
	/** issuance time as unix timestamp (milliseconds) */
	issued_at?: number;
	/** expiration time as unix timestamp (milliseconds) */
	expires_at?: number;
}
