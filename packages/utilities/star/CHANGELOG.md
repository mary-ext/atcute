# @atcute/star

## 0.2.1

### Patch Changes

- d3f036e: reject non-minimal varints in `fromUint8Array()` and `fromStream()`
- 1f5a80f: refill before allocating in `fromStream()` to avoid allocating on EOF and reuse
  single-chunk reads across chunk boundaries
- Updated dependencies [844f259]
  - @atcute/varint@2.0.3

## 0.2.0

### Minor Changes

- fae6f10: update codec to match the current DASL STAR specification

  - add `0x01` pair markers and `0x00` terminal byte, rejecting truncated archives and trailing data
  - raise varint limit to 9 bytes and remove format-level size limits on the writer
  - add `maxMetaLength` reader option and lower default reader limits (`5 MiB` meta/value, `8 KiB`
    key)

## 0.1.0

### Minor Changes

- 47d816f: initial commit
