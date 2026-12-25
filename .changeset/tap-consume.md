---
'@atcute/tap': major
---

replace `subscribe()` with `consume()`

events are acknowledged when the handler returns, and retried if it throws.

```ts
// before
for await (const { event, ack } of tap.subscribe()) {
	await processEvent(event);
	await ack();
}

// after
const consumer = tap.consume({
	handle: (event) => processEvent(event),
});

await consumer.done;
```

up to 16 events are now handled at once, set `concurrency` to 1 for the previous behavior.
