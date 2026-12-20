# @atcute/util-text

## 1.3.5

### Patch Changes

- 0a46c8e: skip segmentation in `isGraphemeLengthInRange` when `min` is 1 and UTF-16 length fits
  within `max`

## 1.3.4

### Patch Changes

- 67f733e: update unicode-segmenter to 0.17.0.

## 1.3.3

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish

## 1.3.2

### Patch Changes

- ae3438d: extend the exact-count fast path from ASCII to Latin-1, so grapheme length checks on
  precomposed accented text skip segmentation

## 1.3.1

### Patch Changes

- 8e81a91: drop C source files from published package

## 1.3.0

### Minor Changes

- 1b72c8c: drop native binaries

## 1.2.0

### Minor Changes

- a98ed21: native grapheme counting

## 1.1.1

### Patch Changes

- d7a8f60: add ASCII fast-path to grapheme counting

## 1.1.0

### Minor Changes

- 2aee780: add isGraphemeLengthInRange function
