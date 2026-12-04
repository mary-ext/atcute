---
'@atcute/xrpc-server': patch
---

match the `Bearer` auth scheme case-insensitively and reject empty bearer tokens in
`ServiceJwtVerifier.verifyRequest()`
