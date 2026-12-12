---
'@atcute/repo': minor
---

consolidate MST utilities into `@atcute/repo` (replacing `@atcute/mst`), adding sync and async MST
implementations, block storage primitives, and subpath exports

```ts
import { Mst } from '@atcute/repo/mst/sync';

const tree = Mst.open(blockSource, commit.data);
const {
	root,
	tree: next,
	newBlocks,
} = tree.apply([{ action: 'set', key: 'app.bsky.feed.post/3k...', value: newCid }]);
```
