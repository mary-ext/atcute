# @atcute/oauth-node-client

## 3.2.1

### Patch Changes

- ae6227a: throw from `OAuthSession#handle()` when refreshing a rejected token fails temporarily or
  is aborted, instead of returning the 401 as if the session was revoked

  the 401 is still returned when the session is deleted, revoked, or cannot be refreshed.

- Updated dependencies [90fc75b]
- Updated dependencies [ad2a340]
- Updated dependencies [fbbe229]
- Updated dependencies [dcb7bf3]
- Updated dependencies [80f6ca6]
- Updated dependencies [9bb8e93]
  - @atcute/identity-resolver@3.0.2
  - @atcute/identity@3.0.2
  - @atcute/lexicons@3.0.2
  - @atcute/oauth-types@1.2.1
  - @atcute/util-fetch@2.2.0

## 3.2.0

### Minor Changes

- 37c5d31: accept `signal` across `restore()`, `callback()`, `revoke()`,
  `OAuthSession#getTokenInfo()`, and `OAuthSession#signOut()`

  caller signals are combined with the internal refresh timeout, and `restore()` also forwards
  `allowStale` to authorization server metadata resolution when `refresh` is `false`.

  ```ts
  const session = await oauth.restore(sessionId, {
  	signal: AbortSignal.timeout(5_000),
  });
  ```

- 655f4fa: support `display`, `uiLocales`, `maxAge`, and `authorizationDetails` options in
  `authorize()`
- 4d4f671: implement `Disposable` (`dispose()` / `[Symbol.dispose]()`) on `OAuthClient`

  cleans up background timers on internal caches created when custom stores aren't provided.

  ```ts
  using oauth = new OAuthClient({
  	// ...
  });
  ```

- 542b327: add `expectedState` option to `callback()` for login CSRF verification

  validated with a constant-time comparison before reading or consuming state from `stateStore`.

  ```ts
  const { session, state } = await oauth.callback(params, {
  	expectedState: stateCookie ?? '',
  });
  ```

- 3384386: add `OAuthClient.fetchMetadata()` static helper for fetching and validating remote client
  metadata documents
- cf1b111: add `isSessionInvalidError()` to distinguish permanent session failures from transient
  errors

  also treats `400 invalid_client` during refresh as a terminal `TokenRefreshError`.

  ```ts
  import { isSessionInvalidError } from '@atcute/oauth-node-client';

  try {
  	const session = await oauth.restore(sessionId);
  } catch (err) {
  	if (isSessionInvalidError(err)) {
  		clearSessionCookie();
  	}
  }
  ```

- 11a7d5f: return an unsubscribe function from `OAuthClient#addEventListener()`
- 2b30399: expose `serverMetadata` on `OAuthSession`
- 3ddc868: add `stateTtl` option to `OAuthClient` to configure authorization state expiry (defaults
  to 10 minutes)

### Patch Changes

- 9b1d30d: rebuild `OAuthSession`'s DPoP signer when the stored session's DPoP key changes
- 188a291: throw `AuthMethodUnsatisfiableError` when client authentication can no longer be
  satisfied and delete the unusable session on `restore()`
- 9b1d30d: coalesce concurrent `401 invalid_token` retries onto a single token refresh

  avoids triggering a redundant second refresh when multiple in-flight requests fail with the same
  expired access token, and skips deleting the session if a concurrent re-login already replaced it.

- 71b50fa: fall back to `message` when `error_description` is absent on OAuth error responses
- 71b50fa: mint a fresh `client_assertion` when retrying `use_dpop_nonce` responses
- d098f15: make `revoke()` idempotent when the session is already missing or malformed
- 9b1d30d: recover from `invalid_grant` during refresh when another process rotated the token
  concurrently without a `requestLock`
- b56d781: allow ephemeral ports in `authorize()` when matching portless loopback IP `redirect_uris`
  per RFC 8252 §7.3
- 2b549f6: persist the loopback `client_id` on `StoredSession` so restored CLI sessions continue
  refreshing and revoking even if the client's configured scopes change
- d7b1273: unref `MemoryStore` autopurge timers so they don't keep Node.js processes alive, and
  clear pending timers on `clear()`
- d098f15: propagate `sessionStore` errors instead of treating them as deleted sessions

  transient storage errors no longer surface as `TokenRefreshError`, malformed stored sessions are
  deleted and reported as `TokenInvalidError`, and failed refresh writes clean up the now-invalid
  stored session.

- 65ea538: cap the token refresh staleness window to 20% of token lifetime so short-lived tokens
  aren't immediately treated as stale
- 9b1d30d: prevent an in-flight token refresh from resurrecting a signed-out session or clobbering a
  concurrent re-login
- 28589b9: reject JARM `response` callback parameters explicitly
- 180b5b1: retain the existing refresh token when a refresh response omits `refresh_token` per RFC
  6749 §6
- f7adc02: guard `OAuthSession#handle()` against cross-origin URLs and redirected 401 responses

  absolute URLs targeting another origin are forwarded without `Authorization` or `DPoP` headers,
  and `401 invalid_token` responses from cross-origin redirects (such as presigned blob URLs) no
  longer trigger token refresh or session deletion.

- 28589b9: enforce `StoredState.expiresAt` in `callback()` and only persist authorization state
  after PAR succeeds
- Updated dependencies [7d8d23c]
- Updated dependencies [a169011]
- Updated dependencies [7038a1a]
- Updated dependencies [d8be6b5]
- Updated dependencies [c5b1b55]
- Updated dependencies [85572d5]
- Updated dependencies [552a64d]
- Updated dependencies [6209192]
- Updated dependencies [8061b10]
- Updated dependencies [ed42ca3]
- Updated dependencies [5f2d934]
- Updated dependencies [704ec4c]
- Updated dependencies [6d6afc5]
  - @atcute/lexicons@3.0.1
  - @atcute/oauth-crypto@1.1.0
  - @atcute/oauth-keyset@0.2.0
  - @atcute/oauth-types@1.2.0
  - @atcute/util-fetch@2.1.1

## 3.1.0

### Minor Changes

- 1e873b7: add `allowHttp` option to `OAuthClient` for developing against `http://` loopback servers

  ```ts
  const oauth = new OAuthClient({
  	// ...
  	allowHttp: process.env.NODE_ENV === 'development',
  });
  ```

### Patch Changes

- c294633: limit authorization server error response size
- 827120a: reject `http://` endpoints in authorization server metadata unless `allowHttp` is set
- 25a6066: refuse redirects on authorization server requests
- Updated dependencies [6674681]
- Updated dependencies [d7c284a]
- Updated dependencies [2a85771]
- Updated dependencies [fb66d6e]
- Updated dependencies [8eb5f09]
  - @atcute/identity-resolver@3.0.1
  - @atcute/identity@3.0.1
  - @atcute/oauth-crypto@1.0.2

## 3.0.0

### Major Changes

- d78a6a4: bump `@atcute/lexicons` peer dependency to v3

### Patch Changes

- Updated dependencies [531e622]
- Updated dependencies [0de94c4]
- Updated dependencies [f074b4f]
- Updated dependencies [f09f8ef]
- Updated dependencies [7c0f27f]
- Updated dependencies [ef37fc5]
- Updated dependencies [2d7506f]
- Updated dependencies [d78a6a4]
- Updated dependencies [d78a6a4]
  - @atcute/identity@3.0.0
  - @atcute/lexicons@3.0.0
  - @atcute/oauth-types@1.1.0
  - @atcute/identity-resolver@3.0.0
  - @atcute/client@6.0.0

## 2.1.0

### Minor Changes

- 8da41bc: allow multiple sessions per DID via custom `createSessionId` keys

  ```ts
  const oauth = new OAuthClient({
  	// ...
  	createSessionId: ({ sub, state }) => `${sub}:${crypto.randomUUID()}`,
  });

  const { session } = await oauth.callback(params);
  const sessionId = session.sessionId;

  await oauth.restore(sessionId);
  await oauth.revoke(sessionId);
  ```

## 2.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/identity-resolver@2.0.1
  - @atcute/identity@2.0.1
  - @atcute/lexicons@2.0.2
  - @atcute/util-fetch@2.0.1
  - @atcute/client@5.1.1
  - @atcute/oauth-crypto@1.0.1
  - @atcute/oauth-keyset@0.1.2
  - @atcute/oauth-types@1.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [63a1d80]
- Updated dependencies [0fb5499]
- Updated dependencies [f45af74]
- Updated dependencies [6aa06fb]
- Updated dependencies [1437627]
- Updated dependencies [8d4aebc]
- Updated dependencies [d64ddf1]
- Updated dependencies [7d530ad]
- Updated dependencies [ceea6eb]
  - @atcute/client@5.0.0
  - @atcute/identity@2.0.0
  - @atcute/identity-resolver@2.0.0
  - @atcute/lexicons@2.0.0
  - @atcute/oauth-types@1.0.0
  - @atcute/oauth-crypto@1.0.0
  - @atcute/util-fetch@2.0.0
  - @atcute/oauth-keyset@0.1.1

## 1.1.1

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [d174298]
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/client@4.2.2
  - @atcute/identity@1.1.5
  - @atcute/identity-resolver@1.2.3
  - @atcute/lexicons@1.3.1

## 1.1.0

### Minor Changes

- 0463193: public client support

### Patch Changes

- Updated dependencies [0463193]
  - @atcute/oauth-types@0.1.1

## 1.0.0

### Major Changes

- aee92d3: refactor key management to use `@atcute/oauth-crypto`

  key generation and PKCS#8 import now return JWKs directly - no separate import step needed. keys
  are imported and cached transparently when first used for signing.

  **renamed exports:**

  | before               | after                        |
  | -------------------- | ---------------------------- |
  | `generatePrivateKey` | `generateClientAssertionKey` |
  | `importPkcs8Key`     | `importClientAssertionPkcs8` |

  **removed exports:**
  - `importJwkKey` - JWKs can now be used directly without importing
  - `exportJwkKey` - `generateClientAssertionKey` already returns a JWK

  **renamed types:**

  | before       | after                       |
  | ------------ | --------------------------- |
  | `PrivateKey` | `ClientAssertionPrivateJwk` |

  **removed types:**
  - `ImportKeyOptions` - key import functions now have a simpler signature
  - `SigningAlgorithm` - import from `@atcute/oauth-crypto` if needed

  **migration:**

  ```ts
  // before
  import {
  	generatePrivateKey,
  	importJwkKey,
  	exportJwkKey,
  	type PrivateKey,
  } from '@atcute/oauth-node-client';

  const key = await generatePrivateKey('main', 'ES256');
  const jwk = await exportJwkKey(key);
  const imported = await importJwkKey(jwk);
  const keyset = new Keyset([imported]);

  // after
  import {
  	generateClientAssertionKey,
  	type ClientAssertionPrivateJwk,
  } from '@atcute/oauth-node-client';

  // generateClientAssertionKey returns a JWK directly
  const jwk = await generateClientAssertionKey('main', 'ES256');
  // JWKs can be used directly - no import step needed
  const keyset = new Keyset([jwk]);

  // loading from environment/storage:
  const storedJwk = JSON.parse(process.env.PRIVATE_KEY_JWK!) as ClientAssertionPrivateJwk;
  const keyset = new Keyset([storedJwk]);
  ```

### Patch Changes

- b113eaf: manual redirect handling for CF workers support
- d7863ad: allow passing multiple prompts as fallback values
- a2e12fc: make use of @atcute/oauth-types and @atcute/oauth-keyset
- Updated dependencies [e73fddf]
  - @atcute/lexicons@1.2.7

## 0.1.3

### Patch Changes

- 5c9f96c: add scope builder for constructing OAuth scopes

  the `scope` namespace provides type-safe helpers for building atproto OAuth scope strings.

  ```ts
  import { OAuthClient, scope } from '@atcute/oauth-node-client';

  const oauth = new OAuthClient({
  	metadata: {
  		// ...
  		scope: [
  			scope.include({
  				nsid: 'app.bsky.authFullApp',
  				aud: 'did:web:api.bsky.app#bsky_appview',
  			}),
  			scope.include({
  				nsid: 'chat.bsky.authFullChatClient',
  				aud: 'did:web:api.bsky.chat#bsky_chat',
  			}),

  			scope.rpc({ lxm: ['com.atproto.moderation.createReport'], aud: '*' }),
  			scope.blob({ accept: ['image/*', 'video/*'] }),
  			scope.account({ attr: 'email', action: 'manage' }),
  			scope.identity({ attr: 'handle' }),
  		],
  	},

  	// ...
  });
  ```

- Updated dependencies [10ec011]
  - @atcute/identity-resolver@1.2.1

## 0.1.2

### Patch Changes

- d206199: remove unnecessary in-memory lock

  SessionGetter has no need to pull in a default lock function for single-process usage,
  CachedGetter already provides guarantee that only one session restoration can happen at a time for
  a given DID.

## 0.1.1

### Patch Changes

- 937b6a3: do not check if jwks_uri is same-origin
