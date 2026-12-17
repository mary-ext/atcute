---
'@atcute/oauth-browser-client': patch
---

reuse the identity resolved during `createAuthorizationUrl()` in `finalizeAuthorization()` when the
returned `sub` matches
