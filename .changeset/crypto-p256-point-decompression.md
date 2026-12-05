---
'@atcute/crypto': patch
---

optimize `uncompressP256Point()` using an addition chain for the P-256 modular square root and
`DataView` 64-bit reads/writes
