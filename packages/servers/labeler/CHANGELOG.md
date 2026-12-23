# @atcute/labeler

## 2.0.1

### Patch Changes

- 0e5cd4a: fix a memory leak when a subscriber leaves, or the label store fails, right as
  `subscribeLabels()` switches from backfill to live events
- Updated dependencies [e5794cb]
- Updated dependencies [438ffd1]
- Updated dependencies [fbbe229]
  - @atcute/cbor@2.3.9
  - @atcute/crypto@3.1.1
  - @atcute/lexicons@3.0.2

## 2.0.0

### Major Changes

- d78a6a4: bump `@atcute/lexicons` peer dependency to v3

### Patch Changes

- Updated dependencies [ff92232]
- Updated dependencies [80d1dfc]
- Updated dependencies [b8a4c4a]
- Updated dependencies [afabcdd]
- Updated dependencies [e8afd54]
- Updated dependencies [94663d1]
- Updated dependencies [a868927]
- Updated dependencies [f69f007]
- Updated dependencies [ce7674a]
- Updated dependencies [d42bf0e]
- Updated dependencies [6095b5a]
- Updated dependencies [3354667]
- Updated dependencies [60128e2]
- Updated dependencies [8f11ca8]
- Updated dependencies [ef37fc5]
- Updated dependencies [d78a6a4]
  - @atcute/atproto@5.0.0
  - @atcute/crypto@3.0.0
  - @atcute/lexicons@3.0.0

## 1.0.2

### Patch Changes

- cdd949b: replace the inlined queue with `@mary-ext/ds-queue`

## 1.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/atproto@4.0.3
  - @atcute/lexicons@2.0.2
  - @atcute/crypto@2.4.2
  - @atcute/cbor@2.3.5

## 1.0.0

### Patch Changes

- Updated dependencies [d64ddf1]
  - @atcute/lexicons@2.0.0
  - @atcute/atproto@4.0.0

## 0.1.1

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [d174298]
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/atproto@3.1.12
  - @atcute/cbor@2.3.3
  - @atcute/lexicons@1.3.1
