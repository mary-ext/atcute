---
'@atcute/jetstream': patch
---

report `null` and other non-object messages to `onError` when `validateEvents` is off, instead of
throwing an uncaught exception
