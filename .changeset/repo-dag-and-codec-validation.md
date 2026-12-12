---
'@atcute/repo': patch
---

harden readers and decoders against MST cycles, shared subtrees, excessive depth, non-DAG-CBOR CIDs,
and non-tag-42 link or non-byte CBOR fields; preserve stray record blocks in `fromStream()` when
multiple keys share a record CID
