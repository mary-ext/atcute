---
'@atcute/xrpc-server': patch
---

apply `clockLeeway` to `maxAge` checks and reject future `iat` beyond `clockLeeway` in
`ServiceJwtVerifier`
