---
'@atcute/lex-cli': major
---

add `lex.lock.json` lockfile and `--update` / `--frozen` modes to `pull`

`lex-cli pull` now records DAG-CBOR integrity CIDs and upstream provenance (`git` commit rev/path or
`atproto` URI/authority/record CID) in `lex.lock.json` and leaves already-locked entries untouched
by default.

- use `lex-cli pull --update [pattern...]` to re-resolve matching sources/NSIDs from upstream
  (preserving existing on-disk files and lock entries if an upstream fetch fails)
- use `lex-cli pull --frozen` for read-only offline verification in CI (exits `2` on drift)
