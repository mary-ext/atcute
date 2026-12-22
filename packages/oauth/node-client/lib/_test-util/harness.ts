import type { ActorResolver, ResolvedActor } from '@atcute/identity-resolver';
import type { Did } from '@atcute/lexicons';
import { fromBase64Url } from '@atcute/multibase';
import {
	type ClientAssertionPrivateJwk,
	type DpopVerifyResult,
	generateClientAssertionKey,
	sha256Base64Url,
	verifyDpopProof,
} from '@atcute/oauth-crypto';
import type {
	AtprotoAuthorizationServerMetadata,
	AtprotoProtectedResourceMetadata,
	PublicClientMetadata,
} from '@atcute/oauth-types';
import { decodeUtf8From } from '@atcute/uint8array';

import { vi } from 'vitest';

import {
	type AuthorizeOptions,
	type CallbackResult,
	OAuthClient,
	type OAuthClientStores,
	type PublicOAuthClientOptions,
} from '../oauth-client.ts';
import type { Awaitable } from '../types/misc.ts';
import type { StoredSession } from '../types/sessions.ts';
import type { StoredState } from '../types/states.ts';
import { MemoryStore } from '../utils/memory-store.ts';

export const TEST_DID: Did = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz';
export const OTHER_DID: Did = 'did:plc:z72i7hdynmk6r22z27h6tvur';
export const PDS_URL = 'https://pds.example.com';
export const ISSUER = 'https://auth.example.com';
export const CLIENT_ID = 'https://app.example.com/oauth-client-metadata.json';
export const REDIRECT_URI = 'https://app.example.com/oauth/callback';

/** authorize target resolving to {@link TEST_DID} */
export const ACCOUNT = { type: 'account', identifier: TEST_DID } as const;

// #region fixtures

export const createAsMetadata = (
	overrides?: Partial<AtprotoAuthorizationServerMetadata>,
): AtprotoAuthorizationServerMetadata => {
	const issuer = overrides?.issuer ?? ISSUER;

	return {
		issuer,
		authorization_endpoint: `${issuer}/oauth/authorize`,
		token_endpoint: `${issuer}/oauth/token`,
		pushed_authorization_request_endpoint: `${issuer}/oauth/par`,
		revocation_endpoint: `${issuer}/oauth/revoke`,
		dpop_signing_alg_values_supported: ['ES256'],
		scopes_supported: ['atproto'],
		response_types_supported: ['code'],
		grant_types_supported: ['authorization_code', 'refresh_token'],
		code_challenge_methods_supported: ['S256'],
		token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
		token_endpoint_auth_signing_alg_values_supported: ['ES256'],
		authorization_response_iss_parameter_supported: true,
		require_pushed_authorization_requests: true,
		client_id_metadata_document_supported: true,
		...overrides,
	};
};

export const createPrMetadata = (
	overrides?: Partial<AtprotoProtectedResourceMetadata>,
): AtprotoProtectedResourceMetadata => ({
	resource: PDS_URL,
	authorization_servers: [ISSUER],
	scopes_supported: ['atproto'],
	bearer_methods_supported: ['header'],
	...overrides,
});

export const createTokenResponse = (overrides?: Record<string, unknown>): Record<string, unknown> => ({
	access_token: 'access-1',
	refresh_token: 'refresh-1',
	token_type: 'DPoP',
	expires_in: 3600,
	scope: 'atproto',
	sub: TEST_DID,
	...overrides,
});

export const invalidTokenResponse = (scheme = 'DPoP'): Response => {
	return new Response(null, {
		status: 401,
		headers: { 'WWW-Authenticate': `${scheme} error="invalid_token"` },
	});
};

/**
 * decodes a JWT without verifying it.
 *
 * @param jwt compact JWT
 * @returns its header and payload
 */
// oxlint-disable-next-line typescript/no-explicit-any
export const decodeJwt = (jwt: string): { header: any; payload: any } => {
	const [header, payload] = jwt.split('.', 2).map((segment) => {
		return JSON.parse(decodeUtf8From(fromBase64Url(segment)));
	});

	return { header, payload };
};

/**
 * holds back `setTimeout` callbacks scheduled for exactly `ms`, so that a test can act while the code under
 * test is known to be waiting. undone by `vi.restoreAllMocks()`.
 *
 * @param ms delay to intercept
 * @returns promise that resolves once a wait has started, and a function that ends it
 */
export const holdTimeout = (ms: number): { started: Promise<void>; release: () => void } => {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const original = globalThis.setTimeout;

	const hold = (callback: () => void, delay?: number, ...args: unknown[]): unknown => {
		if (delay !== ms) {
			return Reflect.apply(original, globalThis, [callback, delay, ...args]);
		}

		void released.promise.then(callback);
		started.resolve();
		return undefined;
	};

	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- setTimeout carries runtime-specific statics
	vi.spyOn(globalThis, 'setTimeout').mockImplementation(hold as typeof setTimeout);

	return { started: started.promise, release: () => released.resolve() };
};

// #endregion

// #region fake server

interface AuthorizationRequest {
	params: URLSearchParams;
	jkt: string;
}

interface Grant {
	clientId: string;
	jkt: string;
}

/**
 * in-memory authorization server and PDS.
 *
 * verifies the DPoP proof on every request, and tracks codes, PKCE challenges and single-use refresh tokens,
 * so that a client breaking the protocol fails whichever test it's in. tokens are numbered in issuance order:
 * `access-1` and `refresh-1`, then `access-2` and so on.
 */
export class FakeOAuthServer {
	/** account that signs in, and what its identity resolves to */
	identity: ResolvedActor;
	asMetadata: AtprotoAuthorizationServerMetadata;
	prMetadata: AtprotoProtectedResourceMetadata;

	/** URL of every request, in order */
	readonly requests: string[] = [];
	readonly parRequests: URLSearchParams[] = [];
	readonly tokenRequests: URLSearchParams[] = [];
	readonly revokeRequests: URLSearchParams[] = [];

	/** replaces the pushed authorization response, unless it returns nothing */
	onPar?: (params: URLSearchParams) => Awaitable<Response | void>;
	/** replaces the token response, unless it returns nothing */
	onToken?: (params: URLSearchParams) => Awaitable<Response | void>;
	/** replaces the revocation response, unless it returns nothing */
	onRevoke?: (params: URLSearchParams) => Awaitable<Response | void>;
	/** answers authenticated requests to the PDS */
	onResource?: (request: Request, proof: DpopVerifyResult) => Awaitable<Response>;
	/** answers requests to any other origin */
	onForeign?: (request: Request) => Awaitable<Response>;

	#authorizations = new Map<string, AuthorizationRequest>();
	#codes = new Map<string, AuthorizationRequest>();
	#refreshTokens = new Map<string, Grant>();
	#seenJtis = new Set<string>();
	#issued = 0;

	constructor({ issuer = ISSUER, pds = PDS_URL }: { issuer?: string; pds?: string } = {}) {
		this.identity = { did: TEST_DID, handle: 'alice.example.com', pds };
		this.asMetadata = createAsMetadata({ issuer });
		this.prMetadata = createPrMetadata({ resource: pds, authorization_servers: [issuer] });
	}

	/** tokens revoked so far, in order */
	get revoked(): (string | null)[] {
		return this.revokeRequests.map((params) => params.get('token'));
	}

	/** token requests that attempted a refresh */
	get refreshRequests(): URLSearchParams[] {
		return this.tokenRequests.filter((params) => params.get('grant_type') === 'refresh_token');
	}

	/**
	 * approves a pushed authorization request on behalf of the user.
	 *
	 * @param stateId state the client sent
	 * @returns parameters the user agent is redirected back with
	 */
	approve(stateId: string): URLSearchParams {
		const authorization = this.#authorizations.get(stateId);
		if (authorization === undefined) {
			throw new Error(`no authorization request with state ${stateId}`);
		}

		const code = `code-${stateId}`;
		this.#codes.set(code, authorization);

		return new URLSearchParams({ code, state: stateId, iss: this.asMetadata.issuer });
	}

	readonly fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const { origin, pathname } = new URL(request.url);
		this.requests.push(request.url);

		if (origin === this.prMetadata.resource) {
			if (pathname === '/.well-known/oauth-protected-resource') {
				return Response.json(this.prMetadata);
			}
			if (this.onResource !== undefined) {
				return await this.#handleResource(request, this.onResource);
			}
		}

		switch (request.url) {
			case `${this.asMetadata.issuer}/.well-known/oauth-authorization-server`: {
				return Response.json(this.asMetadata);
			}
			case this.asMetadata.pushed_authorization_request_endpoint: {
				return await this.#handlePar(request);
			}
			case this.asMetadata.token_endpoint: {
				return await this.#handleToken(request);
			}
			case this.asMetadata.revocation_endpoint: {
				return await this.#handleRevoke(request);
			}
		}

		if (this.onForeign !== undefined) {
			return await this.onForeign(request);
		}

		throw new Error(`unexpected fetch to ${request.url}`);
	};

	async #handlePar(request: Request): Promise<Response> {
		const { params, jkt } = await this.#readForm(request);
		this.parRequests.push(params);

		const override = await this.onPar?.(params);
		if (override) {
			return override;
		}

		const state = params.get('state')!;
		this.#authorizations.set(state, { params, jkt });

		return Response.json({ request_uri: `urn:ietf:params:oauth:request_uri:${state}`, expires_in: 60 });
	}

	async #handleToken(request: Request): Promise<Response> {
		const { params, jkt } = await this.#readForm(request);
		this.tokenRequests.push(params);

		const override = await this.onToken?.(params);
		if (override) {
			return override;
		}

		const clientId = params.get('client_id')!;

		switch (params.get('grant_type')) {
			case 'authorization_code': {
				const code = params.get('code')!;
				const authorization = this.#codes.get(code);
				this.#codes.delete(code);

				if (
					authorization === undefined ||
					authorization.jkt !== jkt ||
					authorization.params.get('client_id') !== clientId ||
					authorization.params.get('redirect_uri') !== params.get('redirect_uri') ||
					authorization.params.get('code_challenge') !== (await sha256Base64Url(params.get('code_verifier')!))
				) {
					return invalidGrant('code does not match an approved authorization request');
				}

				break;
			}
			case 'refresh_token': {
				const token = params.get('refresh_token')!;
				const grant = this.#refreshTokens.get(token);
				this.#refreshTokens.delete(token);

				if (grant === undefined || grant.jkt !== jkt || grant.clientId !== clientId) {
					return invalidGrant('refresh token is unknown, spent, or bound to another client');
				}

				break;
			}
			default: {
				throw new Error(`unexpected grant_type ${params.get('grant_type')}`);
			}
		}

		const seq = ++this.#issued;
		this.#refreshTokens.set(`refresh-${seq}`, { clientId, jkt });

		return Response.json(
			createTokenResponse({
				access_token: `access-${seq}`,
				refresh_token: `refresh-${seq}`,
				sub: this.identity.did,
			}),
		);
	}

	async #handleRevoke(request: Request): Promise<Response> {
		const { params } = await this.#readForm(request);
		this.revokeRequests.push(params);

		const override = await this.onRevoke?.(params);
		if (override) {
			return override;
		}

		this.#refreshTokens.delete(params.get('token')!);
		return new Response(null, { status: 200 });
	}

	async #handleResource(
		request: Request,
		respond: NonNullable<FakeOAuthServer['onResource']>,
	): Promise<Response> {
		const proof = await this.#verifyProof(request);

		const token = request.headers.get('authorization')?.match(/^DPoP (.+)$/)?.[1];
		if (token === undefined || proof.claims.ath !== (await sha256Base64Url(token))) {
			throw new Error(`proof for ${request.url} is not bound to its access token`);
		}

		return await respond(request, proof);
	}

	async #readForm(request: Request): Promise<{ params: URLSearchParams; jkt: string }> {
		const { jkt } = await this.#verifyProof(request);
		const params = new URLSearchParams(await request.text());

		const assertion = params.get('client_assertion');
		if (assertion !== null) {
			const { payload } = decodeJwt(assertion);
			this.#consumeJti(payload.jti);

			if (payload.sub !== params.get('client_id') || payload.aud !== this.asMetadata.issuer) {
				throw new Error(`client assertion was minted for another client or server`);
			}
		}

		return { params, jkt };
	}

	async #verifyProof(request: Request): Promise<DpopVerifyResult> {
		const { origin, pathname } = new URL(request.url);
		const result = await verifyDpopProof(request.headers.get('dpop'), {
			method: request.method,
			url: origin + pathname,
		});

		this.#consumeJti(result.claims.jti);
		return result;
	}

	#consumeJti(jti: string): void {
		if (this.#seenJtis.has(jti)) {
			throw new Error(`jti ${jti} was replayed`);
		}
		this.#seenJtis.add(jti);
	}
}

const invalidGrant = (description: string): Response => {
	return Response.json({ error: 'invalid_grant', error_description: description }, { status: 400 });
};

// #endregion

// #region client

export interface TestClientOptions extends Pick<
	PublicOAuthClientOptions,
	'allowHttp' | 'createSessionId' | 'requestLock' | 'stateTtl'
> {
	/** server to talk to. created if omitted */
	server?: FakeOAuthServer;
	/** makes this a public client with the given metadata. confidential if omitted */
	publicMetadata?: PublicClientMetadata;
	/** client keys. generated if omitted */
	keyset?: ClientAssertionPrivateJwk[];
	/** scope in the confidential client's metadata */
	scope?: string;
	/** session store. created if omitted */
	sessions?: MemoryStore<string, StoredSession>;
	/** caches to use instead of the built-in ones */
	caches?: Partial<Omit<OAuthClientStores, 'sessions' | 'states'>>;
}

export interface TestClient {
	oauth: OAuthClient;
	server: FakeOAuthServer;
	sessions: MemoryStore<string, StoredSession>;
	states: MemoryStore<string, StoredState>;
	/** goes through the whole authorization flow */
	login: (options?: Partial<AuthorizeOptions>) => Promise<CallbackResult>;
}

/**
 * creates an OAuth client wired to a fake server and in-memory stores.
 *
 * @param options client overrides
 * @returns client and the parts it's made of
 */
export const createTestClient = async (options: TestClientOptions = {}): Promise<TestClient> => {
	const {
		server = new FakeOAuthServer(),
		publicMetadata,
		keyset,
		scope = 'atproto',
		sessions = new MemoryStore(),
		caches,
		...rest
	} = options;

	const states = new MemoryStore<string, StoredState>();
	const actorResolver: ActorResolver = { resolve: async () => server.identity };
	const base = { ...rest, actorResolver, stores: { sessions, states, ...caches }, fetch: server.fetch };

	const oauth =
		publicMetadata !== undefined
			? new OAuthClient({ ...base, metadata: publicMetadata })
			: new OAuthClient({
					...base,
					metadata: { client_id: CLIENT_ID, redirect_uris: [REDIRECT_URI], scope },
					keyset: keyset ?? [await generateClientAssertionKey('main', 'ES256')],
				});

	const login: TestClient['login'] = async (authorizeOptions) => {
		const { stateId } = await oauth.authorize({ target: ACCOUNT, ...authorizeOptions });
		return await oauth.callback(server.approve(stateId));
	};

	return { oauth, server, sessions, states, login };
};

// #endregion
