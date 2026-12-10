---
'@atcute/xrpc-server': patch
---

exit the subscription loop immediately after `drain()` when the connection aborts while
backpressured
