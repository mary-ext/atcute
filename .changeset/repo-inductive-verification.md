---
'@atcute/repo': minor
---

add `verifyRepo()`, `verifyRecordProof()`, `verifyInductiveCommit()`, and `readCommitOps()`

```ts
import { verifyRecordProof } from '@atcute/repo/verify';

const result = await verifyRecordProof({ did, collection, rkey, carBytes, publicKey });
if (result.status === 'present') {
	result.record;
}
```
