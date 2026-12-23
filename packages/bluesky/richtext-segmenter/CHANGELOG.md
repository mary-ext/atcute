# @atcute/bluesky-richtext-segmenter

## 3.0.3

### Patch Changes

- 507b69a: skip facets that overlap an earlier one, instead of applying them to the text left over

## 3.0.2

### Patch Changes

- 5a2f055: fix zero-length and overlapping facets stealing the following character.
- 303d1c1: fix a lone high surrogate dropping the facet that follows it.

## 3.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish

## 3.0.0

### Major Changes

- 507aba8: make `segmentize` generic

  I've marked this as a major change but it shouldn't pose any issues for most cases. this change
  should allow this segmenter to be used anywhere and not just on Bluesky's rich text interfaces.

## 2.0.4

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
- Updated dependencies [17c6f4a]
- Updated dependencies [b30da0e]
  - @atcute/lexicons@1.2.2
  - @atcute/bluesky@3.2.5

## 2.0.3

### Patch Changes

- Updated dependencies [e2d3d00]
- Updated dependencies [1b1bd64]
- Updated dependencies [61b0fd1]
  - @atcute/bluesky@3.0.2
  - @atcute/lexicons@1.0.2

## 2.0.2

### Patch Changes

- Updated dependencies [6abad75]
- Updated dependencies [5310da3]
- Updated dependencies [3125bf6]
- Updated dependencies [480e58b]
- Updated dependencies [5ec9a3c]
- Updated dependencies [69db9c7]
- Updated dependencies [a53b88a]
  - @atcute/lexicons@1.0.1
  - @atcute/bluesky@3.0.1

## 2.0.1

### Patch Changes

- Updated dependencies [d02554d]
- Updated dependencies [af85dca]
  - @atcute/bluesky@3.0.0

## 2.0.0

### Patch Changes

- Updated dependencies [9d05dfd]
- Updated dependencies [ecce2c6]
- Updated dependencies [13f35e4]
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
  - @atcute/bluesky@2.0.0
