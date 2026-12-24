# @atcute/oauth-browser-client

## 7.0.3

### Patch Changes

- ed42688: stop reporting stored sessions as deleted while Firefox is quitting

  requests retried at that point failed with `TokenRefreshError: session deleted`, leading apps to
  sign the user out.

## 7.0.2

### Patch Changes

- 1cb0f1a: stop `OAuthUserAgent#handle()` from sending the access token and a DPoP proof to other
  origins when given an absolute or protocol-relative URL

  such requests now go out without credentials.

- Updated dependencies [90fc75b]
- Updated dependencies [fbbe229]
- Updated dependencies [69aff08]
  - @atcute/identity-resolver@3.0.2
  - @atcute/lexicons@3.0.2
  - @atcute/multibase@1.2.6

## 7.0.1

### Patch Changes

- f30c8dc: fail queued requests immediately once a session is found to be revoked, instead of each
  one retrying the refresh and waiting up to 2 seconds
- 9392ee7: throw from `OAuthUserAgent#handle()` when refreshing a rejected token fails temporarily
  or is aborted, instead of returning the 401 as if the session was revoked

  the 401 is still returned when the session is deleted, revoked, or cannot be refreshed.

## 7.0.0

### Major Changes

- 87797cf: drop the automatic migration of pre-5.0.0 single-key `localStorage` sessions

  sessions still stored in the legacy format are no longer read, and their users have to sign in
  again.

- 87797cf: throw `LoginError` on issuer mismatch and `FetchResponseError` on malformed token
  responses instead of `TypeError`, and drop the redundant `status` parameter from
  `FetchResponseError`
- 87797cf: split synchronous session reads out of `getSession()` into `getStoredSession()`

  ```ts
  // before
  const session = await getSession(did, { allowStale: true });
  const agent = new OAuthUserAgent(session);

  // after
  const session = getStoredSession(did);
  if (session) {
  	const agent = new OAuthUserAgent(session);
  }
  ```

  the `allowStale` and `noCache` options have been dropped

- 87797cf: refresh expired tokens before sending the request in `OAuthUserAgent#handle()`, throwing
  if the refresh fails

  previously the expired token was sent anyway, and a failed refresh returned the PDS's 401
  response. if you detect dead sessions by looking for a 401, catch `TokenRefreshError` as well.

### Minor Changes

- 87797cf: add top-level `signOut()` helper to revoke and delete a session by DID

  ```ts
  import { signOut } from '@atcute/oauth-browser-client';

  await signOut(did);
  ```

### Patch Changes

- 87797cf: include client assertions on token revocation requests and accept empty `200 OK`
  responses per RFC 7009
- 87797cf: avoid gating concurrent requests on origins that never return a `DPoP-Nonce` header
- 87797cf: re-check storage once when the `invalid_grant` reconcile wait times out without a
  broadcast
- 87797cf: revoke newly issued tokens if post-exchange identity resolution fails in
  `finalizeAuthorization()`
- 87797cf: prevent an in-flight token refresh from resurrecting a session deleted or signed out
  concurrently
- 87797cf: reuse the identity resolved during `createAuthorizationUrl()` in
  `finalizeAuthorization()` when the returned `sub` matches
- Updated dependencies [7d8d23c]
- Updated dependencies [a169011]
- Updated dependencies [7038a1a]
- Updated dependencies [d8be6b5]
- Updated dependencies [c5b1b55]
- Updated dependencies [9654644]
- Updated dependencies [85cdd6a]
  - @atcute/lexicons@3.0.1
  - @atcute/uint8array@1.2.2

## 6.0.1

### Patch Changes

- 874a8a5: refuse redirects on authorization server requests
- Updated dependencies [6674681]
- Updated dependencies [d7c284a]
- Updated dependencies [2a85771]
- Updated dependencies [8eb5f09]
  - @atcute/identity-resolver@3.0.1
  - @atcute/oauth-crypto@1.0.2

## 6.0.0

### Major Changes

- d78a6a4: bump `@atcute/lexicons` peer dependency to v3

### Patch Changes

- Updated dependencies [ef37fc5]
- Updated dependencies [2d7506f]
- Updated dependencies [d78a6a4]
- Updated dependencies [d78a6a4]
  - @atcute/lexicons@3.0.0
  - @atcute/oauth-types@1.1.0
  - @atcute/identity-resolver@3.0.0
  - @atcute/client@6.0.0

## 5.1.0

### Minor Changes

- 452b070: expose `error` and `description` on `AuthorizationError` to distinguish OAuth errors such
  as `access_denied`.

### Patch Changes

- Updated dependencies [0e68928]
- Updated dependencies [0e68928]
  - @atcute/lexicons@2.1.1

## 5.0.2

### Patch Changes

- 3aa397e: reword the session deleted error message.
- Updated dependencies [60d1a1d]
  - @atcute/identity-resolver@2.0.2

## 5.0.1

### Patch Changes

- 523178e: send authorization server requests as `application/x-www-form-urlencoded` instead of JSON
- Updated dependencies [fd1b049]
  - @atcute/client@5.1.2

## 5.0.0

### Major Changes

- 8eb8602: drop the automatic migration of pre-3.0.0 DPoP keys

  sessions still holding the legacy key format now fail on use, and their users have to sign in
  again.

- a2148c6: require the Web Locks API in `configureOAuth` and throw an error when unavailable.

### Minor Changes

- a2148c6: add `onPersistError` option to `configureOAuth`, invoked when updated session data fails
  to write to storage.
- a2148c6: add `staleAccessToken` option to `SessionGetOptions`, ensuring 401 `invalid_token`
  retries perform a token refresh when the cached access token matches the rejected token.

### Patch Changes

- b3a9740: cap the wait on the per-origin DPoP nonce gate.
- b3a9740: a `Request` input carrying a body now skips the DPoP nonce retry instead of replaying.
- a2148c6: authorization code exchange now revokes the token grant only on definitive validation
  failures.
- a2148c6: preserve the existing refresh token when a refresh response omits `refresh_token`, in
  compliance with RFC 6749 §6.
- c2b00a9: `configureOAuth` now disposes the previously initialized database when reconfigured.
- 1608535: handle `invalid_grant` errors during token refresh by checking if another document
  rotated the token concurrently.
- dd59f86: store session records under distinct localStorage keys instead of a single object.
- a2148c6: fixes `OAuthUserAgent` to rebuild its DPoP key signer when adopting a session with an
  updated DPoP key.
- a2148c6: `OAuthUserAgent#getSession` now clears only its own pending refresh promise.

## 4.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/identity-resolver@2.0.1
  - @atcute/multibase@1.2.4
  - @atcute/lexicons@2.0.2
  - @atcute/client@5.1.1
  - @atcute/oauth-crypto@1.0.1
  - @atcute/oauth-types@1.0.1

## 4.0.0

### Patch Changes

- Updated dependencies [63a1d80]
- Updated dependencies [0fb5499]
- Updated dependencies [8d4aebc]
- Updated dependencies [d64ddf1]
- Updated dependencies [7d530ad]
  - @atcute/client@5.0.0
  - @atcute/identity-resolver@2.0.0
  - @atcute/lexicons@2.0.0
  - @atcute/oauth-types@1.0.0
  - @atcute/oauth-crypto@1.0.0

## 3.0.1

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- 157172a: avoid unhandled rejections when session refresh fails
- Updated dependencies [d174298]
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/client@4.2.2
  - @atcute/identity-resolver@1.2.3
  - @atcute/lexicons@1.3.1

## 3.0.0

### Major Changes

- aee92d3: internalize implementation details and remove re-exports

  **removed exports:**
  - `OAuthServerAgent` class (internal)
  - `DPoPKey` type → use `DpopPrivateJwk` from `@atcute/oauth-crypto`
  - `IdentityResolver`, `ResolvedIdentity`, `ResolveIdentityOptions`,
    `DefaultIdentityResolverOptions` → use `ActorResolver` and related types from
    `@atcute/identity-resolver`
  - `defaultIdentityResolver` (deprecated) → use `LocalActorResolver` from
    `@atcute/identity-resolver`
  - re-exported oauth-types (`OAuthTokenResponse`, `AuthorizationServerMetadata`, `ClientMetadata`,
    `OAuthParResponse`, `ProtectedResourceMetadata`) → import from `@atcute/oauth-types` directly

  **changed types:**
  - `FetchClientAssertionParams.jkt` removed (now computed internally)

  **stored session format:**

  internal DPoP key format changed from `DPoPKey` to `DpopPrivateJwk`. existing sessions are
  automatically migrated on first access.

  **migration:**

  ```ts
  // before
  import {
  	type DPoPKey,
  	type IdentityResolver,
  	defaultIdentityResolver,
  } from '@atcute/oauth-browser-client';

  // after
  import type { DpopPrivateJwk } from '@atcute/oauth-crypto';
  import { LocalActorResolver, type ActorResolver } from '@atcute/identity-resolver';
  ```

  types re-exported from `@atcute/oauth-types` now have an `OAuth` prefix:

  ```ts
  // before
  import type { AuthorizationServerMetadata, ClientMetadata } from '@atcute/oauth-browser-client';

  // after
  import type { OAuthAuthorizationServerMetadata, OAuthClientMetadata } from '@atcute/oauth-types';
  ```

  custom `ClientAssertionFetcher` implementations should remove `jkt`:

  ```ts
  // before
  const fetchAssertion: ClientAssertionFetcher = async ({ jkt, aud, createDpopProof }) => {
  	// jkt was passed to your backend
  };

  // after
  const fetchAssertion: ClientAssertionFetcher = async ({ aud, createDpopProof }) => {
  	// backend should compute jkt from the DPoP proof instead
  };
  ```

### Minor Changes

- 751161f: support passing nonce in client assertion fetcher

### Patch Changes

- 29b911e: make use of @atcute/oauth-types
- Updated dependencies [e73fddf]
- Updated dependencies [f859da9]
  - @atcute/lexicons@1.2.7
  - @atcute/multibase@1.1.7

## 2.0.3

### Patch Changes

- 387b291: do not pass URL instances to fetch()
- Updated dependencies [387b291]
  - @atcute/client@4.1.1

## 2.0.2

### Patch Changes

- 18afebb: replace IdentityResolver with ActorResolver

  not marking the functions as deprecated yet, I think those can come later.

- Updated dependencies [a562b63]
- Updated dependencies [9c8a343]
- Updated dependencies [1b2c79f]
  - @atcute/uint8array@1.0.6
  - @atcute/identity-resolver@1.2.0

## 2.0.1

### Patch Changes

- 7d3da57: request client assertion during PAR request

## 2.0.0

### Major Changes

- bac1b0f: allow passing user-provided state during authorization

  `createAuthorizationUrl` now takes in an optional `state` property

  ```ts
  const authUrl = await createAuthorizationUrl({
  	// ...
  	state: {
  		// ...
  	},
  });
  ```

  `finalizeAuthorization` now returns an object containing `session` and your provided `state`.

  ```ts
  const { session, state } = await finalizeAuthorization(params);
  ```

- bac1b0f: handle and DID document resolution are now externalized.

  although we've provided a "guide" on how to do your own handle resolution, the client itself still
  had to make its own resolution for post-authorization verification checks. this change finally
  makes it possible for you to supply a resolver for the client to use, and you're required to
  provide them.

  after upgrading, you would supply an `identityResolver` to `configureOAuth`. there is a built-in
  identity resolver implementation that takes in a handle and DID document resolver (which you can
  use `@atcute/identity-resolver` with.)

  ```ts
  import { configureOAuth, defaultIdentityResolver } from '@atcute/oauth-browser-client';

  import {
  	CompositeDidDocumentResolver,
  	PlcDidDocumentResolver,
  	WebDidDocumentResolver,
  	XrpcHandleResolver,
  } from '@atcute/identity-resolver';

  configureOAuth({
  	// ... existing config

  	identityResolver: defaultIdentityResolver({
  		// AT Protocol handles resolve via DNS TXT record or HTTP well-known endpoints.
  		// since web apps lack direct DNS access and face CORS restrictions, we're using
  		// Bluesky's AppView for this example.
  		//
  		// NOTE: Bluesky may log handle resolutions and requester info per their privacy
  		// policy. consider the privacy implications of this arrangement and change this
  		// setup if unsuitable for your use case.
  		handleResolver: new XrpcHandleResolver({
  			serviceUrl: 'https://public.api.bsky.app',
  		}),

  		didDocumentResolver: new CompositeDidDocumentResolver({
  			methods: {
  				plc: new PlcDidDocumentResolver(),
  				web: new WebDidDocumentResolver(),
  			},
  		}),
  	}),
  });
  ```

  `resolveFromIdentity` and `resolveFromService` has been removed as a result. instead, pass the
  target directly to `createAuthorizationUrl`.

  ```ts
  const authUrl = await createAuthorizationUrl({
  	target: { type: 'account', identifier: 'mary.my.id' },
  	//   or { type: 'pds', serviceUrl: 'https://bsky.social' }

  	// ... existing options
  });
  ```

### Minor Changes

- bac1b0f: allow customizing some parts of the authorization process

  `createAuthorizationUrl` now takes in optional `prompt`, `display`, `locale` fields.

  ```ts
  const authUrl = createAuthorizationUrl({
  	// ...
  	display: 'popup',
  });
  ```

- 80b400e: add support for client assertions.

  this adds an optional `fetchClientAssertion` callback to `configureOAuth` that lets you fetch
  client assertions from your backend, allowing your client to be classified as a confidential
  client.

  ```ts
  import { configureOAuth } from '@atcute/oauth-browser-client';

  configureOAuth({
  	// ... existing config

  	async fetchClientAssertion({ jkt, aud, createDpopProof }) {
  		const dpop = await createDpopProof('https://example.com/api/client-assertion');

  		const response = await fetch('https://example.com/api/client-assertion', {
  			method: 'POST',
  			headers: {
  				dpop: dpop,
  				'content-type': 'application/json',
  			},
  			body: JSON.stringify({ jkt, aud }),
  		});

  		const data = await response.json();

  		return {
  			client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
  			client_assertion: data.assertion,
  		};
  	},
  });
  ```

## 1.0.27

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
- Updated dependencies [17c6f4a]
- Updated dependencies [b30da0e]
  - @atcute/lexicons@1.2.2
  - @atcute/uint8array@1.0.5
  - @atcute/multibase@1.1.6
  - @atcute/identity@1.1.1
  - @atcute/client@4.0.4

## 1.0.26

### Patch Changes

- 691f5cc: remove `iss` field from dpop jwt tokens
- 1fd2796: remove redundant check before request instantiation
- 9870d55: check if retried request returns a new nonce

  in case the authorization server is set up to always return a new nonce every request.

- Updated dependencies [2fe5658]
- Updated dependencies [c1582e0]
  - @atcute/identity@1.0.3
  - @atcute/client@4.0.4

## 1.0.25

### Patch Changes

- 6dcb891: increase random string length for PKCE challenge

## 1.0.24

### Patch Changes

- 83c069d: use nanoid again for random string generation
- Updated dependencies [0e6e5eb]
- Updated dependencies [a2dbb16]
- Updated dependencies [9ef363f]
  - @atcute/uint8array@1.0.3
  - @atcute/lexicons@1.0.4
  - @atcute/multibase@1.1.5
  - @atcute/client@4.0.4
  - @atcute/identity@1.0.3

## 1.0.23

### Patch Changes

- Updated dependencies [bd446e4]
  - @atcute/client@4.0.3

## 1.0.22

### Patch Changes

- a3f9e9b: only include URL origin and pathname in `htu` when signing DPoP requests

## 1.0.21

### Patch Changes

- Updated dependencies [61b0fd1]
  - @atcute/lexicons@1.0.2
  - @atcute/client@4.0.2
  - @atcute/identity@1.0.2

## 1.0.20

### Patch Changes

- Updated dependencies [ede65cf]
- Updated dependencies [6abad75]
- Updated dependencies [5310da3]
- Updated dependencies [3125bf6]
- Updated dependencies [5ec9a3c]
- Updated dependencies [69db9c7]
  - @atcute/uint8array@1.0.2
  - @atcute/lexicons@1.0.1
  - @atcute/multibase@1.1.4
  - @atcute/client@4.0.1
  - @atcute/identity@1.0.1

## 1.0.19

### Patch Changes

- Updated dependencies [551c67a]
- Updated dependencies [d02554d]
- Updated dependencies [d02554d]
  - @atcute/identity@1.0.0
  - @atcute/client@4.0.0

## 1.0.18

### Patch Changes

- Updated dependencies [49028fb]
  - @atcute/client@3.1.0

## 1.0.17

### Patch Changes

- Updated dependencies [9d05dfd]
- Updated dependencies [13f35e4]
- Updated dependencies [5aedfc5]
- Updated dependencies [a47373f]
- Updated dependencies [45cc699]
- Updated dependencies [2d10bd8]
- Updated dependencies [8aedcc5]
- Updated dependencies [45cfe46]
- Updated dependencies [813679f]
- Updated dependencies [24be9be]
- Updated dependencies [d3fbc7e]
- Updated dependencies [c7e8573]
- Updated dependencies [61bd8d2]
- Updated dependencies [87a99f1]
  - @atcute/client@3.0.0
  - @atcute/multibase@1.1.3

## 1.0.16

### Patch Changes

- e6d7ec5: use browser-native base64 serialization when possible

## 1.0.15

### Patch Changes

- a71c388: always return stale values from getWithLapsed

## 1.0.14

### Patch Changes

- 3cbf73e: store updatedAt value for DPoP nonces

  we were checking against expiresAt, which was incorrect, the optimization check that'd defer
  requests never actually went through.
