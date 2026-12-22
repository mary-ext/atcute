---
'@atcute/oauth-browser-client': patch
---

throw from `OAuthUserAgent#handle()` when refreshing a rejected token fails temporarily or is
aborted, instead of returning the 401 as if the session was revoked

the 401 is still returned when the session is deleted, revoked, or cannot be refreshed.
