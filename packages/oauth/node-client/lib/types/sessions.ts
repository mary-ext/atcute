import type { DpopPrivateJwk } from '@atcute/oauth-crypto';

import type { ClientAuthMethod } from '../oauth-client-auth.ts';
import type { Store } from '../utils/store.ts';

import type { TokenSet } from './token-set.ts';

/** stored session data. */
export interface StoredSession {
	/** DPoP private key */
	dpopKey: DpopPrivateJwk;
	/** client authentication method */
	authMethod: ClientAuthMethod;
	/** token data (includes iss, aud, sub, scope, tokens) */
	tokenSet: TokenSet;
	/** loopback client_id used when this session was created, preserved across scope changes */
	clientId?: string;
}

/** session store, keyed by session ID (defaults to user's DID) */
export type SessionStore = Store<string, StoredSession>;
