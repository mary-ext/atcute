---
'@atcute/oauth-browser-client': patch
---

stop reporting stored sessions as deleted while Firefox is quitting

requests retried at that point failed with `TokenRefreshError: session deleted`, leading apps to
sign the user out.
