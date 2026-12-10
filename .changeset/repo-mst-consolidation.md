---
'@atcute/repo': minor
---

consolidate MST utilities into `@atcute/repo` with sync and async tree implementations and subpath
exports

replaces `@atcute/mst` with synchronous `MSTNode` / `EMPTY_NODE_CID`, sans-I/O `NodeWalker`,
`CidLink`-keyed `BlockMap` / `SyncBlockSource` / `AsyncBlockSource`, immutable `Mst` (sync) and
`AsyncMst` (async, with `getMany` batching) supporting forward and reverse range queries, diffs,
proofs, Sync v1.1 covering proofs, and O(N) bottom-up `buildMstFromEntries()`, exported from both
the root entrypoint and modular subpaths (`./mst`, `./mst/sync`, `./mst/async`, `./mst/node`,
`./storage`, `./reader`, `./streamed-reader`, `./errors`).
