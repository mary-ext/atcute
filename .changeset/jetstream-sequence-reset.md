---
'@atcute/jetstream': patch
---

throw from `subscribeEvents()` when the server's sequence is reset, instead of silently dropping
every event that follows
