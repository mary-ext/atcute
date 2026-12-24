---
'@atcute/jetstream': major
---

replace `@atcute/firehose` with `@atcute/xrpc-subscription` in `subscribeEvents()`

errors that can't be retried are now thrown, and memory use is bounded for slow consumers.

- `onError` is split into `onInvalidMessage`, `onInterrupt`, and `onSaveError`
- `onConnectionOpen` is now `onOpen`
- `onConnectionClose` and `onConnectionError` are now `onInterrupt`
- `ws` is replaced by `WebSocket`, `backoff`, `connectTimeout`, and `recover`
- `validateEvents` is gone, events are always validated
- `CursorStore#load()` is only called once, instead of on every connection
- `FirehoseError` is now `SubscriptionError`

```ts
// before
subscribeEvents({
	service,
	ws: { minReconnectionDelay: 1_000, maxRetries: 10 },
	onConnectionClose: (event) => console.log('disconnected', event.code),
	onError: (err) => console.error(err),
});

// after
subscribeEvents({
	service,
	backoff: { min: 1_000, max: 60_000 },
	recover: (err, { attempt }) => (attempt >= 10 ? false : undefined),
	onInterrupt: (err) => console.log('disconnected', err),
	onInvalidMessage: (err) => console.error(err),
});
```
