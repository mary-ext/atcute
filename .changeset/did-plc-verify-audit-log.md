---
'@atcute/did-plc': major
---

replace `processIndexedEntryLog()` and `processIndexedEntry()` with `verifyAuditLog()` and
`verifyNextEntry()`

```ts
// before
const { canonical } = await processIndexedEntryLog(did, logs);

const head = canonical.at(-1);
if (head && head.operation.type !== 'plc_tombstone') {
	const { rotationKeys } = normalizeOp(head.operation);
}

// after
const { canonical, head, data } = await verifyAuditLog(did, logs);

if (data !== null) {
	const { rotationKeys } = data;
}
```

`verifyNextEntry()` computes the CID by itself, and returns `canonical` in place of `ops`. both now
reject entries that aren't in order of time or belong to another DID, and `verifyAuditLog()` rejects
empty logs and wrong `nullified` flags.
