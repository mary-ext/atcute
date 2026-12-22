---
'@atcute/oauth-browser-client': patch
---

fail queued requests immediately once a session is found to be revoked, instead of each one retrying
the refresh and waiting up to 2 seconds
