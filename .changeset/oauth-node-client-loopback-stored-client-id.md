---
'@atcute/oauth-node-client': patch
---

persist the loopback `client_id` on `StoredSession` so restored CLI sessions continue refreshing and
revoking even if the client's configured scopes change
