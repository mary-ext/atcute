---
'@atcute/oauth-node-client': patch
---

recover from `invalid_grant` during refresh when another process rotated the token concurrently
without a `requestLock`
