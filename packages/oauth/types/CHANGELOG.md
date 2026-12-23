# @atcute/oauth-types

## 1.2.1

### Patch Changes

- dcb7bf3: let bundlers drop the JWK schemas when only the key usage schemas are imported
- 80f6ca6: keep `+` and `%` encoded in the scopes built by `scope.*`

  servers decoded them into something else, so scopes like `image/svg+xml` in `scope.blob()`, or a
  `did:web` with a port in `scope.rpc()`, were rejected or referred to another service.

- Updated dependencies [ad2a340]
- Updated dependencies [fbbe229]
  - @atcute/identity@3.0.2
  - @atcute/lexicons@3.0.2

## 1.2.0

### Minor Changes

- 8061b10: allow optional `application_type` (`'web' | 'native'`) on `ConfidentialClientMetadata` in
  `buildClientMetadata()`

### Patch Changes

- ed42ca3: ignore revoked keys when validating signing keys in `buildClientMetadata()`
- 5f2d934: encode spaces as `%20` instead of `+` in loopback `client_id` URLs
- 704ec4c: reject `id_token` in `atprotoOAuthTokenResponseSchema`
- Updated dependencies [7d8d23c]
- Updated dependencies [a169011]
- Updated dependencies [7038a1a]
- Updated dependencies [d8be6b5]
- Updated dependencies [c5b1b55]
- Updated dependencies [6209192]
  - @atcute/lexicons@3.0.1
  - @atcute/oauth-keyset@0.2.0

## 1.1.0

### Minor Changes

- 2d7506f: add `scope.space()` builder for AT Protocol space permission scopes

### Patch Changes

- Updated dependencies [531e622]
- Updated dependencies [0de94c4]
- Updated dependencies [f074b4f]
- Updated dependencies [f09f8ef]
- Updated dependencies [7c0f27f]
- Updated dependencies [ef37fc5]
  - @atcute/identity@3.0.0
  - @atcute/lexicons@3.0.0

## 1.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/identity@2.0.1
  - @atcute/lexicons@2.0.2
  - @atcute/oauth-keyset@0.1.2

## 1.0.0

### Major Changes

- 7d530ad: migrate from `@badrap/valita` to `valibot`

  exported schemas are now valibot schemas.

  ```ts
  import * as v from 'valibot';
  import { oauthClientMetadataSchema } from '@atcute/oauth-types';

  // before
  const result = oauthClientMetadataSchema.try(input);

  // after
  const result = v.safeParse(oauthClientMetadataSchema, input);
  ```

### Patch Changes

- Updated dependencies [f45af74]
- Updated dependencies [6aa06fb]
- Updated dependencies [1437627]
- Updated dependencies [8d4aebc]
- Updated dependencies [d64ddf1]
  - @atcute/identity@2.0.0
  - @atcute/lexicons@2.0.0
  - @atcute/oauth-keyset@0.1.1

## 0.1.1

### Patch Changes

- 0463193: public client support
