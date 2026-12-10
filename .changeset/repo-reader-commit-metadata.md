---
'@atcute/repo': major
---

expose commit metadata on repository readers and `verifyRecord()`

- `fromUint8Array()` now returns a `SyncRepoReader` exposing `commit`, `commitCid`, and reusable
  iteration
- `fromStream()` adds `commit()` (resolving the root commit before, during, or after iteration) and
  disposes the underlying CAR stream on `dispose()`
- `VerifiedRecord` returned by `verifyRecord()` now also includes `commit`
