# @atcute/oauth-crypto

## 1.1.0

### Minor Changes

- 552a64d: add optional `nbf`, `exp`, and `revoked` lifecycle fields to JWK types and preserve them
  in `derivePublicJwk()`

### Patch Changes

- 85572d5: propagate unexpected body read errors during `use_dpop_nonce` detection in
  `createDpopFetch()`
- Updated dependencies [9654644]
- Updated dependencies [85cdd6a]
- Updated dependencies [6d6afc5]
  - @atcute/uint8array@1.2.2
  - @atcute/util-fetch@2.1.1

## 1.0.2

### Patch Changes

- 8eb5f09: limit authorization server error response size in `createDpopFetch()`

## 1.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/multibase@1.2.4
  - @atcute/uint8array@1.1.3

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
