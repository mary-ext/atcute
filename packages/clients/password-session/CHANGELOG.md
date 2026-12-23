# @atcute/password-session

## 2.1.1

### Patch Changes

- 66355d8: stop `PasswordSession#handle()` from sending the access token to other origins when given
  an absolute or protocol-relative URL

  such requests now go out without credentials.

- Updated dependencies [ad2a340]
- Updated dependencies [fbbe229]
  - @atcute/identity@3.0.2
  - @atcute/lexicons@3.0.2

## 2.1.0

### Minor Changes

- 2b1a714: add `refreshMetadata` option to `PasswordSession.resume()` and `PasswordSession.login()`
  to opt out of background `getSession` metadata fetches

### Patch Changes

- Updated dependencies [7d8d23c]
- Updated dependencies [a169011]
- Updated dependencies [7038a1a]
- Updated dependencies [d8be6b5]
- Updated dependencies [c5b1b55]
  - @atcute/lexicons@3.0.1

## 2.0.0

### Major Changes

- d78a6a4: bump `@atcute/identity` peer dependency to v3
- d78a6a4: bump `@atcute/lexicons` peer dependency to v3

### Patch Changes

- Updated dependencies [531e622]
- Updated dependencies [0de94c4]
- Updated dependencies [f074b4f]
- Updated dependencies [f09f8ef]
- Updated dependencies [7c0f27f]
- Updated dependencies [ef37fc5]
- Updated dependencies [d78a6a4]
  - @atcute/identity@3.0.0
  - @atcute/lexicons@3.0.0
  - @atcute/client@6.0.0

## 1.0.2

### Patch Changes

- b0e6b46: network failures during logout are now treated as transient, preserving the session for
  retry.
- beacbe1: network failures during token refresh are now treated as transient, preserving the
  session for retry.
- Updated dependencies [9882a31]
- Updated dependencies [cb01440]
- Updated dependencies [96c679b]
- Updated dependencies [f31de6d]
- Updated dependencies [8482323]
- Updated dependencies [7bcf27c]
- Updated dependencies [0e039ef]
  - @atcute/lexicons@2.0.3
  - @atcute/identity@2.0.2

## 1.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/identity@2.0.1
  - @atcute/lexicons@2.0.2
  - @atcute/client@5.1.1

## 1.0.0

### Patch Changes

- Updated dependencies [63a1d80]
- Updated dependencies [0fb5499]
- Updated dependencies [f45af74]
- Updated dependencies [6aa06fb]
- Updated dependencies [1437627]
- Updated dependencies [8d4aebc]
- Updated dependencies [d64ddf1]
  - @atcute/client@5.0.0
  - @atcute/identity@2.0.0
  - @atcute/lexicons@2.0.0

## 0.1.1

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [d174298]
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/client@4.2.2
  - @atcute/identity@1.1.5
  - @atcute/lexicons@1.3.1
