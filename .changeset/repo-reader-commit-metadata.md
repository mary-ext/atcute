---
'@atcute/repo': major
---

expose commit metadata, indexed tree access, and updated `verifyRecord()` results

- `fromUint8Array()` now returns a `SyncRepoReader` exposing `commit`, `commitCid`, `blocks`, lazy
  `tree`, and reusable iteration
- `fromStream()` adds `commit()` (resolving the root commit before, during, or after iteration) and
  disposes the underlying CAR stream on `dispose()`
- `VerifiedRecord` returned by `verifyRecord()` now returns `cid` as a `CidLink` and includes
  `bytes`, `commit`, and `commitCid`
