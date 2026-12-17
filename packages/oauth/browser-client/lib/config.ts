import type { ActorResolver } from '@atcute/identity-resolver';

import { initStore } from './store.ts';
import type { ClientAssertionFetcher, PersistErrorHandler } from './types.ts';

export let clientId: string;
export let redirectUri: string;
export let storageName = 'atcute-oauth';
export let fetchClientAssertion: ClientAssertionFetcher | undefined;
export let onPersistError: PersistErrorHandler | undefined;
export let identityResolver: ActorResolver;

export interface ConfigureOAuthOptions {
	/** client metadata */
	metadata: {
		client_id: string;
		redirect_uri: string;
	};

	/** resolves actor identifiers into identity metadata */
	identityResolver: ActorResolver;

	/** optional function to fetch DPoP-bound client assertions from your backend. */
	fetchClientAssertion?: ClientAssertionFetcher;

	/**
	 * called when a session could not be written to storage, e.g. on an exceeded quota. the session stays
	 * usable for the lifetime of the document, but will not survive a reload.
	 */
	onPersistError?: PersistErrorHandler;

	/**
	 * name that will be used as prefix for storage keys needed to persist authentication.
	 *
	 * @default 'atcute-oauth'
	 */
	storageName?: string;
}

/**
 * configures the singleton OAuth client. must be called before using other functions.
 *
 * @param options client configuration
 */
export const configureOAuth = (options: ConfigureOAuthOptions): void => {
	({ identityResolver, fetchClientAssertion, onPersistError } = options);
	({ client_id: clientId, redirect_uri: redirectUri } = options.metadata);

	storageName = options.storageName ?? 'atcute-oauth';
	initStore(storageName);
};
