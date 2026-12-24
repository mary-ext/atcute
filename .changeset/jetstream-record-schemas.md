---
'@atcute/jetstream': minor
---

accept record schemas in `collections` for validating and typing records

```ts
import { AppBskyFeedPost } from '@atcute/bluesky';

const events = subscribeEvents({ service, collections: [AppBskyFeedPost], kinds: ['commit'] });

for await (const event of events) {
	if (event.operation === 'create') {
		console.log(event.record.text);
	}
}
```
