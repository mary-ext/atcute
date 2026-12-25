---
'@atcute/tap': minor
---

add `collections` for validating and typing records

```ts
import { AppBskyFeedPost } from '@atcute/bluesky';

const consumer = tap.consume({
	collections: [AppBskyFeedPost],
	handle(event) {
		if (event.kind === 'record' && event.operation !== 'delete') {
			console.log(event.record.text);
		}
	},
});
```
