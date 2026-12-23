---
'@atcute/did-plc': major
---

send `If-Match` in `PlcClient#submitOperation()`, so that an operation is refused if the identity
has changed since

this throws the new `PlcConflictError`. disputes don't follow the latest operation, so they have to
say which one they're replacing:

```ts
await client.submitOperation(did, dispute, { ifMatch: head.cid });
```
