---
'@atcute/lexicon-doc': patch
---

fix edge cases and clean up traversal in `findExternalReferences`

- treat bare self-NSID refs (without `#main`) as internal `#main` refs
- validate `#fragment` definition IDs on external refs
- guard `doc.defs` lookups against `Object.prototype` keys
- skip redundant walks of already-enqueued definitions
