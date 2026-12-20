---
'@atcute/oauth-node-client': patch
---

propagate `sessionStore` errors instead of treating them as deleted sessions

transient storage errors no longer surface as `TokenRefreshError`, malformed stored sessions are
deleted and reported as `TokenInvalidError`, and failed refresh writes clean up the now-invalid
stored session.
