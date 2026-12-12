---
'@atcute/repo': minor
---

consolidate MST utilities into `@atcute/repo` with sync and async tree implementations and subpath
exports

replaces `@atcute/mst` with synchronous `MSTNode` / `EMPTY_NODE_CID`, `CidLink`-keyed `BlockMap` /
`SyncBlockSource` / `AsyncBlockSource`, read-only `Mst` (sync) and `AsyncMst` (async, with lockstep
`getMany` batching) supporting batched `apply()`, forward and reverse range queries,
`collections()`, diffs, proofs, Sync v1.1 covering proofs, and O(N) bottom-up
`buildMstFromEntries()`, exported from the root entrypoint and modular subpaths (`./mst`,
`./mst/sync`, `./mst/async`, `./mst/node`, `./storage`, `./reader`, `./streamed-reader`,
`./errors`).
