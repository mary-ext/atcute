---
'@atcute/repo': patch
---

harden repository readers against MST cycles, shared subtrees, excessive depth, and non-DAG-CBOR
blocks

- reject MST cycles and shared subtrees with `VisitedCidError` in `fromUint8Array()` and
  `fromStream()`
- enforce `MAX_MST_DEPTH` in `fromStream()`
- require DAG-CBOR (`0x71`) CIDs for commits, MST nodes, and records in readers and `verifyRecord()`
- preserve stray record blocks in `fromStream()` when multiple keys share a record CID
