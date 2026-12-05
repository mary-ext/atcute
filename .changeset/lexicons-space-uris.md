---
'@atcute/lexicons': major
---

add AT Protocol spaces support (`at:space/` URIs, `space-ref` format, and `space()` metadata)

- `ResourceUri`, `isResourceUri`, and `parseResourceUri` now accept both public `at://...` URIs and
  space `at:space/...` URIs.
- **breaking**: `ParsedResourceUri` is now a discriminated union on `type: 'public' | 'space'`. use
  `parsePublicResourceUri` (or narrow on `parsed.type === 'public'`) when only public `at://` URIs
  are expected.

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
