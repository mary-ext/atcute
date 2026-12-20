import type { DpopNonceCache, DpopPrivateJwk } from '@atcute/oauth-crypto';
import type { Keyset } from '@atcute/oauth-keyset';
import type { AtprotoAuthorizationServerMetadata, OAuthClientMetadata } from '@atcute/oauth-types';

import { type ClientAuthMethod, negotiateClientAuth } from './oauth-client-auth.ts';
import { OAuthServerAgent } from './oauth-server-agent.ts';
import type { OAuthResolver } from './resolvers/index.ts';

export interface OAuthServerFactoryOptions {
	/** client metadata */
	clientMetadata: OAuthClientMetadata;
	/** OAuth resolver for metadata discovery */
	resolver: OAuthResolver;
	/** client's private keyset, or undefined for public clients */
	keyset: Keyset | undefined;
	/** DPoP nonce cache, keyed by origin */
	dpopNonces: DpopNonceCache;
	/** custom fetch implementation */
	fetch?: typeof globalThis.fetch;
}

/**
 * factory for creating OAuthServerAgent instances.
 *
 * used to recreate agents from stored session data for token refresh.
 */
export class OAuthServerFactory {
	readonly clientMetadata: OAuthClientMetadata;
	readonly resolver: OAuthResolver;
	readonly keyset: Keyset | undefined;
	readonly dpopNonces: DpopNonceCache;
	readonly fetch?: typeof globalThis.fetch;

	constructor(options: OAuthServerFactoryOptions) {
		this.clientMetadata = options.clientMetadata;
		this.resolver = options.resolver;
		this.keyset = options.keyset;
		this.dpopNonces = options.dpopNonces;
		this.fetch = options.fetch;
	}

	/**
	 * creates an OAuthServerAgent from an issuer and stored session data.
	 *
	 * @param issuer authorization server issuer
	 * @param authMethod client authentication method from stored session
	 * @param dpopKey DPoP key from stored session
	 * @param options fetch and client override options
	 * @returns configured OAuthServerAgent
	 */
	async fromIssuer(
		issuer: string,
		authMethod: ClientAuthMethod,
		dpopKey: DpopPrivateJwk,
		options?: { signal?: AbortSignal; noCache?: boolean; allowStale?: boolean; clientId?: string },
	): Promise<OAuthServerAgent> {
		const serverMetadata = await this.resolver.authorizationServerResolver.resolve(issuer, options);
		return this.fromMetadata(serverMetadata, authMethod, dpopKey, options?.clientId);
	}

	/**
	 * creates an OAuthServerAgent from resolved metadata.
	 *
	 * @param serverMetadata authorization server metadata
	 * @param authMethod client authentication method
	 * @param dpopKey DPoP private key
	 * @param clientId optional loopback client_id override from stored session
	 * @returns configured OAuthServerAgent
	 */
	fromMetadata(
		serverMetadata: AtprotoAuthorizationServerMetadata,
		authMethod: ClientAuthMethod,
		dpopKey: DpopPrivateJwk,
		clientId?: string,
	): OAuthServerAgent {
		// only allow overriding client_id for loopback public sessions
		const resolvedClientId =
			authMethod.method === 'none' && clientId !== undefined && clientId.startsWith('http://localhost')
				? clientId
				: undefined;

		return new OAuthServerAgent({
			authMethod,
			dpopKey,
			serverMetadata,
			clientMetadata: this.clientMetadata,
			clientId: resolvedClientId,
			dpopNonces: this.dpopNonces,
			oauthResolver: this.resolver,
			keyset: this.keyset,
			fetch: this.fetch,
		});
	}

	/**
	 * creates an OAuthServerAgent for a new authorization flow.
	 *
	 * negotiates the auth method with the server.
	 *
	 * @param serverMetadata authorization server metadata
	 * @param dpopKey DPoP private key
	 * @returns configured OAuthServerAgent
	 */
	fromMetadataNewSession(
		serverMetadata: AtprotoAuthorizationServerMetadata,
		dpopKey: DpopPrivateJwk,
	): OAuthServerAgent {
		const authMethod = negotiateClientAuth(serverMetadata, this.keyset);
		return this.fromMetadata(serverMetadata, authMethod, dpopKey);
	}
}
