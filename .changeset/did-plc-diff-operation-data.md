---
'@atcute/did-plc': minor
---

add `diffOperationData()` for listing what changed between two operations

```ts
const changes = diffOperationData(extractOperationData(prev), extractOperationData(next));
// -> [{ field: 'alsoKnownAs', type: 'updated', prev: 'at://alice.test', next: 'at://bob.test' }]
```
