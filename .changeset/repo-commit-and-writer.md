---
'@atcute/repo': minor
---

add commit codec/signing helpers, write staging, proof CAR builders, and preorder CAR exporters

```ts
import { prepareCommit } from '@atcute/repo/writer';

const prepared = await prepareCommit({
	did,
	rev,
	prevData: currentCommit?.data ?? null,
	blocks: blockSource,
	writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3k...', record }],
	signer: privateKey,
});
```
