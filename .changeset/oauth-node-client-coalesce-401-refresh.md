---
'@atcute/oauth-node-client': patch
---

coalesce concurrent `401 invalid_token` retries onto a single token refresh

avoids triggering a redundant second refresh when multiple in-flight requests fail with the same
expired access token, and skips deleting the session if a concurrent re-login already replaced it.
