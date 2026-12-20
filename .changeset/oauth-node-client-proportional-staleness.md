---
'@atcute/oauth-node-client': patch
---

cap the token refresh staleness window to 20% of token lifetime so short-lived tokens aren't
immediately treated as stale
