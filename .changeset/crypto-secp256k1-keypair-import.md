---
'@atcute/crypto': patch
---

verify secp256k1 keypairs in `importRaw()` by deriving and comparing the public key instead of
signing and verifying a challenge
