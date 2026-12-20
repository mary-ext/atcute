# @atcute/oauth-keyset

## 0.2.0

### Minor Changes

- 6209192: filter out revoked, expired (`exp`), and not-yet-valid (`nbf`) keys in `Keyset#list()`

  adds optional `allowRevoked`, `clockTolerance`, and `currentDate` options to `KeySearchOptions`.

### Patch Changes

- Updated dependencies [85572d5]
- Updated dependencies [552a64d]
  - @atcute/oauth-crypto@1.1.0

## 0.1.3

### Patch Changes

- 5474d2d: sort keys with an unrecognized `alg` last instead of first when listing a keyset.

## 0.1.2

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/oauth-crypto@1.0.1

## 0.1.1

### Patch Changes

- Updated dependencies [7d530ad]
  - @atcute/oauth-crypto@1.0.0
