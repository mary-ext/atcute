export { configureOAuth, type ConfigureOAuthOptions } from './config.ts';

export * from './errors.ts';

export {
	createAuthorizationUrl,
	finalizeAuthorization,
	type AuthorizeOptions,
	type AuthorizeTargetOptions,
} from './exchange.ts';
export {
	getSession,
	getStoredSession,
	deleteStoredSession,
	listStoredSessions,
	signOut,
	type SessionGetOptions,
} from './sessions.ts';
export { OAuthUserAgent } from './user-agent.ts';

export type {
	ClientAssertionCredentials,
	ClientAssertionFetcher,
	DpopPrivateJwk,
	ExchangeInfo,
	FetchClientAssertionParams,
	OAuthPrompt,
	PersistErrorHandler,
	PersistedAuthorizationServerMetadata,
	Session,
	TokenInfo,
} from './types.ts';
