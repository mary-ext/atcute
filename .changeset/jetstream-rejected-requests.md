---
'@atcute/jetstream': patch
---

throw when the server rejects a request, instead of retrying forever

this includes cursors that are too old, and filters that are too long.
