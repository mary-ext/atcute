---
'@atcute/lex-cli': major
---

add `lex.lock.json` lockfile and `--update` / `--frozen` modes to `pull`

`lex-cli pull` now records integrity CIDs and provenance in `lex.lock.json` and leaves locked
entries untouched unless `--update` is passed; `--frozen` verifies lockfile integrity offline for CI
