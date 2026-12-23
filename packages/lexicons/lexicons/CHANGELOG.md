# @atcute/lexicons

## 3.0.2

### Patch Changes

- fbbe229: describe integer ranges correctly in validation errors when the minimum is 0 or below, or
  when there's no minimum

## 3.0.1

### Patch Changes

- 7d8d23c: reject backslashes and percent-escapes that don't decode to UTF-8 in AT-URI fragments
- a169011: reject CIDs in `isCid` whose base32 sets bits that the multihash length or the padding
  leave at zero
- 7038a1a: accept an uppercase private-use singleton (`X-fr-CH`, `de-X-foo`) in `isLanguageCode`
- d8be6b5: use regexes for handle, NSID, record key, and AT-URI syntax validation to reduce bundle
  size
- c5b1b55: match RFC 3986 schemes in `isGenericUri`, accepting `+`, `-` and `.`
  (`content-type:text/plan`) and rejecting a leading digit or `_`
- Updated dependencies [9654644]
- Updated dependencies [85cdd6a]
- Updated dependencies [0a46c8e]
  - @atcute/uint8array@1.2.2
  - @atcute/util-text@1.3.5

## 3.0.0

### Major Changes

- ef37fc5: add AT Protocol spaces support (`at:space/` URIs, `space-ref` format, and `space()`
  metadata)

  - `ResourceUri`, `isResourceUri`, and `parseResourceUri` now accept both public `at://...` URIs
    and space `at:space/...` URIs.
  - **breaking**: `ParsedResourceUri` is now a discriminated union on `type: 'public' | 'space'`.
    use `parsePublicResourceUri` (or narrow on `parsed.type === 'public'`) when only public `at://`
    URIs are expected.

    ```ts
    // before
    const { repo, collection, rkey } = parseResourceUri(uri);

    // after (public-only)
    const { repo, collection, rkey } = parsePublicResourceUri(uri);

    // after (public or space)
    const parsed = parseResourceUri(uri);
    if (parsed.type === 'space') {
    	console.log(parsed.spaceDid, parsed.spaceType, parsed.skey);
    } else {
    	console.log(parsed.repo, parsed.collection, parsed.rkey);
    }
    ```

  - add `PublicResourceUri`, `isPublicResourceUri`, and `parsePublicResourceUri` for public `at://`
    URIs.
  - add `SpaceRef`, `SpaceRecordUri`, `SpaceResourceUri`, and their `is*` / `parse*` helpers (plus
    `formatSpaceRef` and `formatSpaceRecordUri`) for `at:space/` URIs.
  - add `spaceRefString()` validation schema for the `space-ref` string format, `space()` metadata
    helper, and the ambient `Spaces` interface.

## 2.1.1

### Patch Changes

- 0e68928: use `@oomfware/eval` for object validator codegen.
- 0e68928: support Trusted Types for object validator codegen. when enforcing Trusted Types, allow
  `atcute-lexicons` in your `trusted-types` CSP directive to use eval-based validators.

## 2.1.0

### Minor Changes

- a73fa3b: add support for declaring a WebSocket subprotocol on XRPC subscriptions.

## 2.0.3

### Patch Changes

- 9882a31: `isResourceUri` and `parseResourceUri` now accept fragment-bearing at-uris up to the 8 KB
  length limit.
- cb01440: `isCanonicalResourceUri` and `parseCanonicalResourceUri` no longer accepts fragments.
- 96c679b: `isCidLink` now rejects objects carrying keys other than `$link`.
- f31de6d: `isDatetime` now accepts years 0001 through 0009.
- 0e039ef: integer validation now accepts negative values.
- Updated dependencies [72fe990]
- Updated dependencies [89f5536]
- Updated dependencies [ffea168]
- Updated dependencies [ea64aa0]
- Updated dependencies [67f733e]
  - @atcute/uint8array@1.1.5
  - @atcute/util-text@1.3.4

## 2.0.2

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/uint8array@1.1.3
  - @atcute/util-text@1.3.3

## 2.0.1

### Patch Changes

- c1cf758: fix forward references in constrained arrays so schemas with circular definitions (such
  as `app.bsky.draft.defs`) no longer throw a "cannot access before initialization" error on import

## 2.0.0

### Major Changes

- d64ddf1: make at-uri parsing throw

  `parseResourceUri` and `parseCanonicalResourceUri` now return the parsed value directly and throw
  `SyntaxError` on invalid input, instead of returning a `Result<T, string>`.

  ```ts
  // before
  const result = parseResourceUri(input);
  if (result.ok) {
  	console.log(result.value.repo);
  }

  // after
  try {
  	const parsed = parseResourceUri(input);
  	console.log(parsed.repo);
  } catch (err) {
  	// SyntaxError on invalid input
  }
  ```

## 1.3.1

### Patch Changes

- 87c00bb: improve literal enum validation lookup performance
- 8b6c404: avoid extra issue joining when array validation aborts early

## 1.3.0

### Minor Changes

- 94065a1: add strict blob validation (blobSize, blobAccept constraints) and collectBlobs utility

## 1.2.10

### Patch Changes

- 2022754: allow referencing records inside objects

## 1.2.9

### Patch Changes

- 95dfb99: forbid empty CIDs in lexicons
- 6e63aab: faster isResourceUri check
- Updated dependencies [fe963f8]
- Updated dependencies [441b28a]
- Updated dependencies [d7a8f60]
  - @atcute/uint8array@1.1.1
  - @atcute/util-text@1.1.1

## 1.2.8

### Patch Changes

- 117416e: faster syntax parsers
- a6d4adc: faster variant dispatch
- a6d4adc: bound checking on resource URIs

## 1.2.7

### Patch Changes

- e73fddf: faster UTF-8 length validation checks
- Updated dependencies [2aee780]
- Updated dependencies [a60d862]
- Updated dependencies [2772033]
  - @atcute/util-text@1.1.0
  - @atcute/uint8array@1.1.0

## 1.2.6

### Patch Changes

- f737494: make use of util-text dependency for grapheme counting

## 1.2.5

### Patch Changes

- 03a13b3: add internal variable for XRPC query/procedure schema usage

## 1.2.4

### Patch Changes

- 630623c: pass default TItem type to NullableSchema

## 1.2.3

### Patch Changes

- 2e2159b: add type for atproto audience

## 1.2.2

### Patch Changes

- 17c6f4a: fix recursive type error

  messed up how I implemented Standard Schema support.

- b30da0e: add `declarationMap` to tsconfig

## 1.2.1

### Patch Changes

- c7355a6: fix TypeScript go-to definition not working on validation schemas
- 171d74f: remove internal kObjectType field

## 1.2.0

### Minor Changes

- 4edc2e4: Standard Schema support
- 2391db5: improved tree-shaking for validation error formatting

### Patch Changes

- 87953c2: consistent object shape for the internal Ok<T> interface

## 1.1.1

### Patch Changes

- 394080c: fix missing NO_SIDE_EFFECTS marker on some validation exports

## 1.1.0

### Minor Changes

- 5383f0c: JIT-compiled object validation

  this doesn't eek out as much performance as I hoped, but the added code was small enough that it
  seemed okay to add.

  this optimization requires the runtime environment to allow the use of `eval()`/`new Function()`,
  and generates an unrolled validation loop.

### Patch Changes

- dee1e70: fix faulty UTF-16 fast-path constraint validation
- cfbbc3e: fix handle syntax conformance
- c061b2a: slight perf optimization to record validation
- 7b590bd: mark generic URIs over 8192 UTF-8 characters as invalid
- 19731f4: fix missing root path on validation errors
- aafe153: return literal enum error if variant is closed

## 1.0.4

### Patch Changes

- a2dbb16: missing `expected` string at the start of constraint validation errors
- 9ef363f: fix optional defaults not being set properly

## 1.0.3

### Patch Changes

- 76ced03: fix development-only assertion

## 1.0.2

### Patch Changes

- 61b0fd1: remove pure annotation from isArray

## 1.0.1

### Patch Changes

- 6abad75: attempt ASCII-only fast-path for UTF-8 length checking
- 5310da3: avoid missing key check if optional
- 3125bf6: optional type parameters for optional and array schema, and xrpc metadata
- 5ec9a3c: avoid in operator when validating variants
- 69db9c7: include expected content-type in xrpc operation schema
