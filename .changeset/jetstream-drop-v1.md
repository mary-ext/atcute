---
'@atcute/jetstream': major
---

drop `JetstreamSubscription` in favor of `subscribeEvents()`

only Jetstream v2 servers are supported now, which includes all of Bluesky's. saved cursors still
work.

```ts
// before
const subscription = new JetstreamSubscription({
	url: 'wss://jetstream2.us-east.bsky.network',
	wantedCollections: ['app.bsky.feed.post'],
	cursor,
});

for await (const event of subscription) {
	if (event.kind === 'commit') {
		const { collection, rkey } = event.commit;
		cursor = event.time_us;
	}
}

// after
const events = subscribeEvents({
	service: 'https://jetstream.us-east.bsky.network',
	collections: ['app.bsky.feed.post'],
	kinds: ['commit'],
	cursor,
});

for await (const event of events) {
	const { collection, rkey } = event;
	cursor = event.cursor;
}
```

`updateOptions()` is replaced by `update()`, which only changes `dids`. Bluesky's servers currently
limit these to around 150 for v2.

the event schemas are gone as well, events are always validated.
