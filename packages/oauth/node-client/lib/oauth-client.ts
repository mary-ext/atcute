import type { ActorResolver } from '@atcute/identity-resolver';
import type { ActorIdentifier, Did } from '@atcute/lexicons';
import {
	type ClientAssertionPrivateJwk,
	type DpopNonceCache,
	type PublicJwk,
	generateDpopKey,
	generatePkce,
} from '@atcute/oauth-crypto';
import { Keyset } from '@atcute/oauth-keyset';
import {
	type AtprotoAuthorizationServerMetadata,
	type AtprotoProtectedResourceMetadata,
	type ConfidentialClientMetadata,
	FALLBACK_ALG,
	type OAuthAuthorizationDetails,
	type OAuthClientMetadata,
	type OAuthPrompt,
	type OAuthResponseMode,
	type PublicClientMetadata,
	buildClientMetadata,
	buildPublicClientMetadata,
	oauthClientIdDiscoverableSchema,
	oauthClientMetadataSchema,
} from '@atcute/oauth-types';
import { parseResponseAsJson, pipe, validateJsonWith } from '@atcute/util-fetch';

import { nanoid } from 'nanoid';
import * as v from 'valibot';

import { CLIENT_METADATA_MAX_SIZE, JSON_MIME } from './constants.ts';
import {
	AuthMethodUnsatisfiableError,
	OAuthCallbackError,
	OAuthResolverError,
	TokenInvalidError,
	TokenRevokedError,
} from './errors.ts';
import type { OAuthServerAgent } from './oauth-server-agent.ts';
import { OAuthServerFactory } from './oauth-server-factory.ts';
import { OAuthSession } from './oauth-session.ts';
import {
	type AuthorizationServerMetadataCache,
	AuthorizationServerMetadataResolver,
} from './resolvers/authorization-server-metadata.ts';
import { OAuthResolver } from './resolvers/index.ts';
import {
	type ProtectedResourceMetadataCache,
	ProtectedResourceMetadataResolver,
} from './resolvers/protected-resource-metadata.ts';
import { type SessionEventListener, SessionGetter } from './session-getter.ts';
import type { Awaitable } from './types/misc.ts';
import type { SessionStore, StoredSession } from './types/sessions.ts';
import type { StateStore, StoredState } from './types/states.ts';
import type { LockFunction } from './utils/lock.ts';
import { MemoryStore } from './utils/memory-store.ts';
import { swallowStoreErrors } from './utils/store.ts';

const DEFAULT_STATE_TTL_MS = 10 * 60 * 1000;

const processClientMetadataResponse = pipe(
	parseResponseAsJson(JSON_MIME, CLIENT_METADATA_MAX_SIZE),
	validateJsonWith(oauthClientMetadataSchema),
);

export interface OAuthClientStores {
	/** session store, keyed by session ID (defaults to DID) */
	sessions: SessionStore;
	/** authorization state store, keyed by state ID (short-lived) */
	states: StateStore;
	/** DPoP nonce cache, keyed by origin (defaults to in-memory) */
	dpopNonces?: DpopNonceCache;
	/** AS metadata cache, keyed by issuer (defaults to in-memory) */
	asMetadata?: AuthorizationServerMetadataCache;
	/** protected resource metadata cache, keyed by origin (defaults to in-memory) */
	prMetadata?: ProtectedResourceMetadataCache;
}

/** options for a confidential OAuth client (with keyset for private_key_jwt) */
export interface ConfidentialOAuthClientOptions {
	/** client metadata */
	metadata: ConfidentialClientMetadata;
	/** client's signing keys (or an already constructed keyset) */
	keyset: Keyset | ClientAssertionPrivateJwk[];
	/** identity resolver for DID/handle resolution */
	actorResolver: ActorResolver;
	/** storage backends */
	stores: OAuthClientStores;

	/** OAuth response mode for authorization responses */
	responseMode?: OAuthResponseMode;
	/** authorization state lifetime in milliseconds (defaults to 10 minutes) */
	stateTtl?: number;
	/** custom session ID generator for multi-session support (defaults to user's DID) */
	createSessionId?: SessionIdGenerator;
	/** lock function for coordinating token refresh, defaults to in-memory */
	requestLock?: LockFunction;

	/** allow PDSes and authorization servers on http:// loopback hosts (for development only) */
	allowHttp?: boolean;
	/** custom fetch implementation */
	fetch?: typeof globalThis.fetch;
}

/** options for a public OAuth client (no keyset, uses token_endpoint_auth_method: 'none') */
export interface PublicOAuthClientOptions {
	/** public client metadata */
	metadata: PublicClientMetadata;
	/** identity resolver for DID/handle resolution */
	actorResolver: ActorResolver;
	/** storage backends */
	stores: OAuthClientStores;

	/** OAuth response mode for authorization responses */
	responseMode?: OAuthResponseMode;
	/** authorization state lifetime in milliseconds (defaults to 10 minutes) */
	stateTtl?: number;
	/** custom session ID generator for multi-session support (defaults to user's DID) */
	createSessionId?: SessionIdGenerator;
	/** lock function for coordinating token refresh, defaults to in-memory */
	requestLock?: LockFunction;

	/** allow PDSes and authorization servers on http:// loopback hosts (for development only) */
	allowHttp?: boolean;
	/** custom fetch implementation */
	fetch?: typeof globalThis.fetch;
}

/**
 * options for creating an OAuth client.
 *
 * - confidential clients provide a `keyset` for private_key_jwt authentication
 * - public clients omit `keyset` and use token_endpoint_auth_method: 'none'
 */
export type OAuthClientOptions = ConfidentialOAuthClientOptions | PublicOAuthClientOptions;

export type AuthorizeTarget =
	| { type: 'account'; identifier: ActorIdentifier }
	| { type: 'pds'; serviceUrl: string };

type OAuthPromptInput = OAuthPrompt | (string & {});

export interface AuthorizeOptions {
	/** target account (handle or DID) or PDS URL */
	target: AuthorizeTarget;
	/** requested scopes (defaults to client metadata scope) */
	scope?: string;
	/** which redirect_uri to use (defaults to first in metadata.redirect_uris) */
	redirectUri?: string;
	/** user-provided state to preserve through flow */
	state?: unknown;
	/** oidc prompt parameter (string or fallback list) */
	prompt?: OAuthPromptInput | readonly OAuthPromptInput[];
	/** oidc display parameter */
	display?: 'page' | 'popup' | 'touch' | 'wap';
	/** oidc ui_locales parameter (space-separated BCP 47 language tags) */
	uiLocales?: string;
	/** oidc max_age parameter (maximum authentication age in seconds) */
	maxAge?: number;
	/** RFC 9396 rich authorization details */
	authorizationDetails?: OAuthAuthorizationDetails;
	/** abort signal */
	signal?: AbortSignal;
}

export interface AuthorizationResult {
	/** URL to redirect user to */
	url: URL;
	/** state ID (the OAuth `state` parameter) */
	stateId: string;
}

/**
 * generates the store key (`sessionId`) for a newly authenticated session.
 *
 * @param ctx verified subject DID and user-provided state from authorize()
 * @returns session ID to store the session under
 */
export type SessionIdGenerator = (ctx: { sub: Did; state: unknown }) => Awaitable<string>;

export interface CallbackOptions {
	/** override redirect_uri for token exchange */
	redirectUri?: string;
	/**
	 * expected OAuth `state` parameter bound to the initiating user agent (e.g. from an HttpOnly cookie) to
	 * prevent login CSRF attacks
	 */
	expectedState?: string;
	/** abort signal */
	signal?: AbortSignal;
}

export interface CallbackResult {
	/** authenticated session */
	session: OAuthSession;
	/** user-provided state from authorize() */
	state: unknown;
}

export interface RestoreOptions {
	/**
	 * 'auto' (default): refresh if token is stale true: force refresh even if not stale false: don't refresh,
	 * return session even if stale
	 */
	refresh?: boolean | 'auto';
	/** abort signal */
	signal?: AbortSignal;
}

export interface RevokeOptions {
	/** abort signal */
	signal?: AbortSignal;
}

export interface FetchClientMetadataOptions {
	/** discoverable HTTPS client_id URL */
	clientId: string;
	/** custom fetch implementation */
	fetch?: typeof globalThis.fetch;
	/** abort signal */
	signal?: AbortSignal;
}

/**
 * OAuth client for AT Protocol.
 *
 * supports both confidential clients (with keyset for private_key_jwt) and public clients (no keyset, uses
 * token_endpoint_auth_method: 'none').
 *
 * handles authorization flow, session management, and token lifecycle.
 */
export class OAuthClient implements Disposable {
	readonly metadata: OAuthClientMetadata;
	readonly keyset: Keyset | undefined;

	private readonly responseMode: OAuthResponseMode;
	private readonly stateTtl: number;
	private readonly createSessionId: SessionIdGenerator | undefined;
	private readonly resolver: OAuthResolver;
	private readonly serverFactory: OAuthServerFactory;
	private readonly sessionGetter: SessionGetter;
	private readonly stateStore: StateStore;
	private readonly fetch: typeof globalThis.fetch;
	private readonly internalStores: Disposable[] = [];

	constructor(options: OAuthClientOptions) {
		const { stores } = options;

		let metadata: OAuthClientMetadata;
		let keyset: Keyset | undefined;

		if ('keyset' in options && options.keyset !== undefined) {
			// confidential client
			keyset = Array.isArray(options.keyset) ? new Keyset(options.keyset) : options.keyset;
			metadata = buildClientMetadata(options.metadata, keyset);
		} else {
			// public client
			keyset = undefined;
			metadata = buildPublicClientMetadata(options.metadata);
		}

		this.metadata = metadata;
		this.keyset = keyset;
		this.responseMode = options.responseMode ?? 'query';

		const stateTtl = options.stateTtl ?? DEFAULT_STATE_TTL_MS;
		if (!Number.isFinite(stateTtl) || stateTtl <= 0) {
			throw new RangeError(`stateTtl must be a positive finite number`);
		}
		this.stateTtl = stateTtl;

		this.createSessionId = options.createSessionId;
		this.fetch = options.fetch ?? globalThis.fetch;

		let protectedResourceMetadataCache = stores.prMetadata;
		if (protectedResourceMetadataCache === undefined) {
			const store = new MemoryStore<string, AtprotoProtectedResourceMetadata>({
				maxSize: 100,
				ttl: 60e3,
				ttlAutopurge: true,
			});
			this.internalStores.push(store);
			protectedResourceMetadataCache = store;
		}

		let authorizationServerMetadataCache = stores.asMetadata;
		if (authorizationServerMetadataCache === undefined) {
			const store = new MemoryStore<string, AtprotoAuthorizationServerMetadata>({
				maxSize: 100,
				ttl: 60e3,
				ttlAutopurge: true,
			});
			this.internalStores.push(store);
			authorizationServerMetadataCache = store;
		}

		let dpopNoncesCache = stores.dpopNonces;
		if (dpopNoncesCache === undefined) {
			const store = new MemoryStore<string, string>({
				maxSize: 100,
				ttl: 60e3,
				ttlAutopurge: true,
			});
			this.internalStores.push(store);
			dpopNoncesCache = store;
		}

		this.resolver = new OAuthResolver(
			options.actorResolver,
			new ProtectedResourceMetadataResolver({
				cache: swallowStoreErrors(protectedResourceMetadataCache),
				allowHttp: options.allowHttp,
				fetch: this.fetch,
			}),
			new AuthorizationServerMetadataResolver({
				cache: swallowStoreErrors(authorizationServerMetadataCache),
				allowHttp: options.allowHttp,
				fetch: this.fetch,
			}),
		);

		this.serverFactory = new OAuthServerFactory({
			clientMetadata: this.metadata,
			resolver: this.resolver,
			keyset: keyset,
			dpopNonces: dpopNoncesCache,
			fetch: this.fetch,
		});

		this.sessionGetter = new SessionGetter({
			sessionStore: stores.sessions,
			serverFactory: this.serverFactory,
			requestLock: options.requestLock,
		});

		this.stateStore = stores.states;
	}

	/**
	 * public JWKS for serving at jwks_uri.
	 *
	 * returns `undefined` for public clients (no keyset).
	 */
	get jwks(): { keys: readonly PublicJwk[] } | undefined {
		return this.keyset?.publicJwks;
	}

	/**
	 * fetches and validates a remote OAuth client metadata document.
	 *
	 * @param options fetch options
	 * @returns validated client metadata
	 * @throws {OAuthResolverError} if the client_id is invalid, fetch fails, or client_id doesn't match
	 */
	static async fetchMetadata(options: FetchClientMetadataOptions): Promise<OAuthClientMetadata> {
		const { clientId, fetch = globalThis.fetch, signal } = options;

		const parsedId = v.safeParse(oauthClientIdDiscoverableSchema, clientId);
		if (!parsedId.success) {
			throw new OAuthResolverError(`invalid discoverable client_id: ${clientId}`);
		}

		const response = await fetch(parsedId.output, {
			headers: { accept: 'application/json' },
			redirect: 'manual',
			signal,
		});

		if (response.status !== 200) {
			throw new OAuthResolverError(`unexpected status ${response.status} from ${clientId}`);
		}

		const { json: metadata } = await processClientMetadataResponse(response);

		if (metadata.client_id !== clientId) {
			throw new OAuthResolverError(`client_id mismatch: expected ${clientId}, got ${metadata.client_id}`);
		}

		return metadata;
	}

	/**
	 * adds a listener for session events (updated, deleted).
	 *
	 * @param listener listener to invoke on session events
	 * @returns unsubscribe function
	 */
	addEventListener(listener: SessionEventListener): () => void {
		return this.sessionGetter.addEventListener(listener);
	}

	/** removes a session event listener. */
	removeEventListener(listener: SessionEventListener): void {
		this.sessionGetter.removeEventListener(listener);
	}

	/** stops background timers on internal caches and releases resources. */
	dispose(): void {
		for (const store of this.internalStores) {
			store[Symbol.dispose]();
		}
	}

	[Symbol.dispose](): void {
		this.dispose();
	}

	/**
	 * starts the authorization flow.
	 *
	 * @param options authorization options
	 * @returns URL to redirect user to and state ID
	 */
	async authorize(options: AuthorizeOptions): Promise<AuthorizationResult> {
		let {
			target,
			scope,
			state: userState,
			redirectUri,
			prompt,
			display,
			uiLocales,
			maxAge,
			authorizationDetails,
			signal,
		} = options;

		if (maxAge !== undefined && (!Number.isInteger(maxAge) || maxAge < 0)) {
			throw new RangeError(`maxAge must be a non-negative integer`);
		}

		if (scope !== undefined) {
			scope = validateRequestedScope(scope, this.metadata.scope!);
		} else {
			scope = this.metadata.scope!;
		}

		if (redirectUri !== undefined) {
			if (!isAllowedRedirectUri(this.metadata.redirect_uris, redirectUri)) {
				throw new TypeError(`specified redirect_uri not in client metadata: ${redirectUri}`);
			}
		} else {
			redirectUri = this.metadata.redirect_uris[0]!;
		}

		// resolve target to AS metadata
		let resolved;
		if (target.type === 'account') {
			resolved = await this.resolver.resolveFromIdentity(target.identifier, {
				signal,
			});
		} else {
			resolved = await this.resolver.resolveFromService(target.serviceUrl, {
				signal,
			});
		}

		const { identity, metadata } = resolved;

		signal?.throwIfAborted();

		const resolvedPrompt = resolvePrompt(prompt, metadata.prompt_values_supported);

		// generate PKCE and DPoP key
		const pkce = await generatePkce();
		const dpopKey = await generateDpopKey(metadata.dpop_signing_alg_values_supported ?? [FALLBACK_ALG]);

		// create server agent and negotiate auth method
		const server = this.serverFactory.fromMetadataNewSession(metadata, dpopKey);

		// generate state
		const stateId = nanoid(24);

		// build PAR request
		const parParams: Record<string, string> = {
			client_id: this.metadata.client_id!,
			redirect_uri: redirectUri,
			response_type: 'code',
			response_mode: this.responseMode,
			scope: scope,
			state: stateId,
			code_challenge: pkce.challenge,
			code_challenge_method: pkce.method,
		};

		// use handle for login_hint, fall back to DID if handle is invalid
		if (identity) {
			parParams.login_hint = identity.handle !== 'handle.invalid' ? identity.handle : identity.did;
		}
		if (resolvedPrompt) {
			parParams.prompt = resolvedPrompt;
		}
		if (display !== undefined) {
			parParams.display = display;
		}
		if (uiLocales !== undefined) {
			parParams.ui_locales = uiLocales;
		}
		if (maxAge !== undefined) {
			parParams.max_age = String(maxAge);
		}
		if (authorizationDetails !== undefined) {
			parParams.authorization_details = JSON.stringify(authorizationDetails);
		}

		// push authorization request before writing state so a failed PAR leaves no orphaned state entry
		const parResponse = await server.pushAuthorizationRequest(parParams, { signal });

		// store authorization state
		const storedState: StoredState = {
			dpopKey,
			authMethod: server.authMethod,
			pkceVerifier: pkce.verifier,
			issuer: metadata.issuer,
			redirectUri,
			sub: identity?.did,
			userState,
			expiresAt: Date.now() + this.stateTtl,
		};

		await this.stateStore.set(stateId, storedState);

		// build authorization URL
		const authUrl = new URL(metadata.authorization_endpoint);
		authUrl.searchParams.set('client_id', this.metadata.client_id!);
		authUrl.searchParams.set('request_uri', parResponse.request_uri);

		return { url: authUrl, stateId };
	}

	/**
	 * handles the OAuth callback.
	 *
	 * @param params URL search params from callback
	 * @param options callback options
	 * @returns session and user state
	 */
	async callback(params: URLSearchParams, options?: CallbackOptions): Promise<CallbackResult> {
		const signal = options?.signal;
		signal?.throwIfAborted();

		if (params.has('response')) {
			throw new OAuthCallbackError('invalid_request', 'JARM response mode is not supported');
		}

		const stateParam = params.get('state');
		const errorParam = params.get('error');
		const codeParam = params.get('code');
		const issParam = params.get('iss');

		// validate state
		if (!stateParam) {
			throw new OAuthCallbackError('invalid_request', 'missing state parameter');
		}

		// verify user-agent-bound state before touching stateStore to prevent login CSRF and probing
		if (options?.expectedState !== undefined && !timingSafeEqualString(stateParam, options.expectedState)) {
			throw new OAuthCallbackError('invalid_request', 'state mismatch', stateParam);
		}

		const storedState = await this.stateStore.get(stateParam, { signal });
		if (!storedState) {
			throw new OAuthCallbackError('invalid_request', 'unknown state', stateParam);
		}

		// delete state immediately to prevent replay
		await this.stateStore.delete(stateParam);

		if (storedState.expiresAt <= Date.now()) {
			throw new OAuthCallbackError('invalid_request', 'state expired', stateParam);
		}

		// check for error response
		if (errorParam) {
			throw new OAuthCallbackError(errorParam, params.get('error_description') ?? undefined, stateParam);
		}

		// validate code
		if (!codeParam) {
			throw new OAuthCallbackError('invalid_request', 'missing code parameter', stateParam);
		}

		// create server agent from stored state
		const server = await this.serverFactory.fromIssuer(
			storedState.issuer,
			storedState.authMethod,
			storedState.dpopKey,
			{ signal },
		);

		// validate iss parameter (RFC 9207 - mix-up attack prevention)
		if (issParam != null) {
			if (server.issuer !== issParam) {
				throw new OAuthCallbackError('invalid_request', 'issuer mismatch', stateParam);
			}
		} else if (server.serverMetadata.authorization_response_iss_parameter_supported) {
			throw new OAuthCallbackError('invalid_request', 'missing iss parameter', stateParam);
		}

		// exchange code for tokens
		const redirectUri = options?.redirectUri ?? storedState.redirectUri;
		const tokenSet = await server.exchangeCode(codeParam, storedState.pkceVerifier, redirectUri, {
			signal,
		});

		// verify expected sub if we resolved one
		if (storedState.sub && tokenSet.sub !== storedState.sub) {
			await server.revoke(tokenSet.refresh_token ?? tokenSet.access_token);
			throw new OAuthCallbackError('invalid_request', 'sub mismatch', stateParam);
		}

		// preserve loopback client_id so subsequent restores survive scope changes
		const storedClientId = this.metadata.client_id?.startsWith('http://localhost')
			? this.metadata.client_id
			: undefined;

		// resolve session ID and store session
		let sessionId: string;
		let previousSession: StoredSession | undefined;
		try {
			sessionId = this.createSessionId
				? await (0, this.createSessionId)({ sub: tokenSet.sub, state: storedState.userState })
				: tokenSet.sub;

			if (!sessionId) {
				throw new TypeError(`sessionId must not be empty`);
			}

			previousSession = await this.sessionGetter.getStored(sessionId);

			await this.sessionGetter.setStored(sessionId, {
				dpopKey: storedState.dpopKey,
				authMethod: server.authMethod,
				tokenSet,
				clientId: storedClientId,
			});
		} catch (err) {
			await server.revoke(tokenSet.refresh_token ?? tokenSet.access_token);
			throw err;
		}

		if (previousSession !== undefined) {
			const prevToken = previousSession.tokenSet.refresh_token ?? previousSession.tokenSet.access_token;
			const newToken = tokenSet.refresh_token ?? tokenSet.access_token;

			if (prevToken !== newToken) {
				try {
					const prevServer = await this.serverFactory.fromIssuer(
						previousSession.tokenSet.iss,
						previousSession.authMethod,
						previousSession.dpopKey,
						{ clientId: previousSession.clientId },
					);
					await prevServer.revoke(prevToken);
				} catch {
					// ignore revocation errors for superseded sessions
				}
			}
		}

		const session = this.createSession(server, tokenSet.sub, sessionId);

		return { session, state: storedState.userState };
	}

	/**
	 * restores an existing session.
	 *
	 * @param sessionId session ID (user's DID by default)
	 * @param options restore options
	 * @returns authenticated session
	 */
	async restore(sessionId: string, options?: RestoreOptions): Promise<OAuthSession> {
		const refresh = options?.refresh ?? 'auto';
		const signal = options?.signal;

		const { dpopKey, authMethod, tokenSet, clientId } = await this.sessionGetter.getSession(
			sessionId,
			refresh,
			{ signal },
		);

		let server: OAuthServerAgent;
		try {
			server = await this.serverFactory.fromIssuer(tokenSet.iss, authMethod, dpopKey, {
				noCache: refresh === true,
				allowStale: refresh === false,
				signal,
				clientId,
			});
		} catch (err) {
			if (err instanceof AuthMethodUnsatisfiableError) {
				await this.sessionGetter.deleteStored(sessionId, err, tokenSet.sub);
			}
			throw err;
		}

		return this.createSession(server, tokenSet.sub, sessionId);
	}

	/**
	 * revokes and deletes a session.
	 *
	 * @param sessionId session ID (user's DID by default)
	 * @param options revoke options
	 */
	async revoke(sessionId: string, options?: RevokeOptions): Promise<void> {
		const signal = options?.signal;
		signal?.throwIfAborted();

		let session: StoredSession | undefined;
		try {
			session = await this.sessionGetter.getStored(sessionId, { signal });
		} catch (err) {
			if (err instanceof TokenInvalidError) {
				return;
			}
			throw err;
		}

		if (session === undefined) {
			return;
		}

		// delete locally before revoking so concurrent refreshes observe the deletion immediately
		await this.sessionGetter.deleteStored(
			sessionId,
			new TokenRevokedError(session.tokenSet.sub, undefined, { sessionId }),
			session,
		);

		try {
			const server = await this.serverFactory.fromIssuer(
				session.tokenSet.iss,
				session.authMethod,
				session.dpopKey,
				{ signal, clientId: session.clientId },
			);
			await server.revoke(session.tokenSet.refresh_token ?? session.tokenSet.access_token, { signal });
		} catch {
			// ignore revocation errors (e.g. rotated key or unreachable AS)
		}
	}

	private createSession(server: OAuthServerAgent, sub: Did, sessionId: string): OAuthSession {
		return new OAuthSession(server, sub, sessionId, this.sessionGetter, this.fetch);
	}
}

const resolvePrompt = (
	prompt: OAuthPromptInput | readonly OAuthPromptInput[] | undefined,
	supported?: readonly OAuthPrompt[],
): OAuthPromptInput | undefined => {
	if (!prompt) {
		return;
	}

	const candidates: readonly OAuthPromptInput[] = typeof prompt === 'string' ? [prompt] : prompt;
	if (candidates.length === 0) {
		return;
	}

	if (!supported) {
		return candidates[0];
	}

	const supportedPrompts: readonly string[] = supported;
	for (const candidate of candidates) {
		if (supportedPrompts.includes(candidate)) {
			return candidate;
		}
	}

	throw new TypeError(
		`prompt not supported by server (provided: ${candidates.join(', ')}, supported: ${supported.join(', ')})`,
	);
};

const parseScope = (scope: string): string[] => {
	return scope.trim().split(/\s+/);
};

const validateRequestedScope = (requested: string, allowed: string): string => {
	const requestedParts = parseScope(requested);
	if (requestedParts.length === 0) {
		throw new TypeError(`missing scope`);
	}

	for (let i = 0, il = requestedParts.length; i < il; i++) {
		const aka = requestedParts[i];

		for (let j = 0; j < i; j++) {
			if (aka === requestedParts[j]) {
				throw new TypeError(`duplicate "${aka}" scope`);
			}
		}
	}

	const allowedParts = parseScope(allowed);
	for (let i = 0, il = requestedParts.length; i < il; i++) {
		const scope = requestedParts[i];

		let found = false;
		for (let j = 0, jl = allowedParts.length; j < jl; j++) {
			if (scope === allowedParts[j]) {
				found = true;
				break;
			}
		}

		if (!found) {
			throw new Error(`requested "${scope}" scope is not within client metadata's scope`);
		}
	}

	return requestedParts.join(' ');
};

const isAllowedRedirectUri = (allowedUris: readonly string[], requested: string): boolean => {
	if (allowedUris.includes(requested)) {
		return true;
	}

	// RFC 8252 §7.3: loopback IP redirect URIs registered without a port match any ephemeral port
	const requestedUrl = URL.parse(requested);
	if (
		!requestedUrl ||
		requestedUrl.protocol !== 'http:' ||
		(requestedUrl.hostname !== '127.0.0.1' && requestedUrl.hostname !== '[::1]')
	) {
		return false;
	}

	for (let idx = 0, len = allowedUris.length; idx < len; idx++) {
		const allowedUrl = URL.parse(allowedUris[idx]!);
		if (
			allowedUrl &&
			allowedUrl.protocol === 'http:' &&
			allowedUrl.hostname === requestedUrl.hostname &&
			allowedUrl.port === '' &&
			allowedUrl.pathname === requestedUrl.pathname &&
			allowedUrl.search === requestedUrl.search &&
			allowedUrl.hash === requestedUrl.hash &&
			allowedUrl.username === requestedUrl.username &&
			allowedUrl.password === requestedUrl.password
		) {
			return true;
		}
	}

	return false;
};

const textEncoder = new TextEncoder();

const timingSafeEqualString = (a: string, b: string): boolean => {
	const aBytes = textEncoder.encode(a);
	const bBytes = textEncoder.encode(b);
	const maxLen = Math.max(aBytes.length, bBytes.length);

	let diff = aBytes.length ^ bBytes.length;
	for (let i = 0; i < maxLen; i++) {
		diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
	}

	return diff === 0;
};
