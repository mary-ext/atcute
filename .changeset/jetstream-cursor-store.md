---
'@atcute/jetstream': major
---

drop `CursorStore`, `memoryCursorStore()`, `cursorSaveInterval`, and `onSaveError`

save `event.cursor` along with your data, or `cursor` of the subscription on an interval.

```ts
// before
const events = subscribeEvents({ service, cursor: store });

// after
const events = subscribeEvents({ service, cursor: await loadCursor() });
setInterval(() => saveCursor(events.cursor), 5_000);
```

cursors are now timestamps that work on any server, existing sequence numbers are still accepted.
