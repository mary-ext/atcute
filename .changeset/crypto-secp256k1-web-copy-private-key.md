---
'@atcute/crypto': patch
---

copy private key bytes in `secp256k1-web` `importRaw()` so mutating or wiping the caller's buffer
does not affect the keypair
