---
'@atcute/xrpc-server': patch
---

pass remaining token validity (`exp + clockLeeway - now`) as the `replayStore` TTL in
`ServiceJwtVerifier`
