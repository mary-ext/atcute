---
'@atcute/repo': major
---

update `fromUint8Array()` and `verifyRecord()` signatures and return values

- `fromUint8Array()` now returns a `SyncRepoReader` with commit metadata, indexed blocks, and lazy
  MST access instead of a bare generator
- `verifyRecord()` now requires `publicKey` (pass `null` explicitly to skip signature verification),
  returns `cid` as a `CidLink`, and includes `bytes`, `commit`, and `commitCid`
- drop internal `readEntry()` and `walkMstEntries()` exports

```ts
// before
const { cid, record } = await verifyRecord({ did, collection, rkey, carBytes });

// after
const { cid, record, commit } = await verifyRecord({
	did,
	collection,
	rkey,
	publicKey: null,
	carBytes,
});
cid.$link;
```
