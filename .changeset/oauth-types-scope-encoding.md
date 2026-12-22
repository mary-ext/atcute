---
'@atcute/oauth-types': patch
---

keep `+` and `%` encoded in the scopes built by `scope.*`

servers decoded them into something else, so scopes like `image/svg+xml` in `scope.blob()`, or a
`did:web` with a port in `scope.rpc()`, were rejected or referred to another service.
