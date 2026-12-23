# @atcute/tid

## 1.1.5

### Patch Changes

- 1e322ff: throw on clock IDs that aren't integers in `create()`, instead of returning a malformed
  TID

## 1.1.4

### Patch Changes

- 02a2cdf: fix `now()` reissuing already-used timestamps when calls outpace the system clock

## 1.1.3

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/time-ms@1.3.3

## 1.1.2

### Patch Changes

- a46b7ef: faster encode/decode
- Updated dependencies [4ac8f90]
  - @atcute/time-ms@1.2.2

## 1.1.1

### Patch Changes

- 5f6813a: use secure random for clockid

## 1.1.0

### Minor Changes

- edf1b0a: use high-precision system time in Node.js

## 1.0.3

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
