---
'@atcute/oauth-node-client': patch
---

unref `MemoryStore` autopurge timers so they don't keep Node.js processes alive, and clear pending
timers on `clear()`
