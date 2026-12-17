import type { Did } from '@atcute/lexicons';

/** private ES256 JWK used for DPoP proofs. */
export interface DpopPrivateJwk {
	/** key type */
	kty: 'EC';
	/** elliptic curve name */
	crv: 'P-256';
	/** JWS signing algorithm */
	alg: 'ES256';
	/** public X coordinate (base64url) */
	x: string;
	/** public Y coordinate (base64url) */
	y: string;
	/** private scalar (base64url) */
	d: string;
	/** optional key usage */
	use?: 'sig';
	/** optional key identifier */
	kid?: string;
}

/** OIDC prompt parameter values. */
export type OAuthPrompt = 'none' | 'login' | 'consent' | 'select_account' | 'create';

/** minimal authorization server metadata persisted alongside a session or pending state. */
export interface PersistedAuthorizationServerMetadata {
	/** authorization server issuer URL */
	issuer: string;
	/** OAuth token endpoint URL */
	token_endpoint: string;
	/** OAuth token revocation endpoint URL, if advertised */
	revocation_endpoint?: string;
}

/** OAuth token bundle stored in a session. */
export interface TokenInfo {
	/** granted OAuth scope string */
	scope: string;
	/** token type (`DPoP`) */
	type: string;
	/** access token expiration timestamp in milliseconds since epoch */
	expires_at?: number;
	/** refresh token, if granted */
	refresh?: string;
	/** access token */
	access: string;
}

/** verified subject, PDS audience, and authorization server endpoints for a session. */
export interface ExchangeInfo {
	/** verified subject DID */
	sub: Did;
	/** resource server (PDS) URL */
	aud: string;
	/** authorization server endpoints */
	server: PersistedAuthorizationServerMetadata;
}

/** persisted OAuth session. */
export interface Session {
	/** DPoP private key bound to this session */
	dpopKey: DpopPrivateJwk;
	/** verified identity and server endpoints */
	info: ExchangeInfo;
	/** current access and refresh tokens */
	token: TokenInfo;
}

/** RFC 7523 JWT bearer client assertion credentials. */
export interface ClientAssertionCredentials {
	/** signed client assertion JWT */
	client_assertion: string;
	/** RFC 7523 client assertion type URI */
	client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
}

/** parameters passed to {@link ClientAssertionFetcher}. */
export interface FetchClientAssertionParams {
	/** authorization server issuer (audience for the assertion) */
	aud: string;
	/**
	 * create a DPoP proof to prove you possess the key for the claimed jkt.
	 *
	 * @param htu origin and pathname to your backend
	 * @param nonce optional DPoP nonce from the server
	 * @returns DPoP proof that can be included in the assertion
	 */
	createDpopProof: (htu: string, nonce?: string) => Promise<string>;
}

/** fetches DPoP-bound client assertion credentials from a client assertion backend. */
export type ClientAssertionFetcher = (
	params: FetchClientAssertionParams,
) => Promise<ClientAssertionCredentials>;

/**
 * called when a session could not be written to persistent storage.
 *
 * @param sub subject whose session could not be persisted
 * @param cause underlying storage failure
 */
export type PersistErrorHandler = (sub: Did, cause: unknown) => void;

/** @internal */
export interface ProtectedResourceMetadata {
	resource: string;
	authorization_servers?: string[];
}

/** @internal */
export interface AuthorizationServerMetadata extends PersistedAuthorizationServerMetadata {
	authorization_endpoint: string;
	pushed_authorization_request_endpoint: string;
	client_id_metadata_document_supported?: boolean;
	response_types_supported?: string[];
	protected_resources?: string[];
}

/** @internal */
export interface ParResponse {
	request_uri: string;
	expires_in: number;
}

/** @internal */
export interface TokenResponse {
	access_token: string;
	token_type: string;
	scope: string;
	sub: Did;
	refresh_token?: string;
	expires_in?: number;
}
