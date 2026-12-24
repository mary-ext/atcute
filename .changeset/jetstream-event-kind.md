---
'@atcute/jetstream': major
---

replace `$type` with `kind` in events from `subscribeEvents()`

commits are now typed by their `operation`, and have a `uri`.

```ts
// before
if (event.$type === 'network.bsky.jetstream.subscribeEvents#commit') {
	const uri = `at://${event.did}/${event.collection}/${event.rkey}`;
}

// after
if (event.kind === 'commit') {
	const uri = event.uri;
}
```
