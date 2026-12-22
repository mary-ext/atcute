---
'@atcute/oauth-node-client': patch
---

throw from `OAuthSession#handle()` when refreshing a rejected token fails temporarily or is aborted,
instead of returning the 401 as if the session was revoked

the 401 is still returned when the session is deleted, revoked, or cannot be refreshed.
