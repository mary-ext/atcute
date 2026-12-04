---
'@atcute/crypto': patch
---

validate secp256k1 private key scalars and verify keypairs in `importRaw()` by deriving and
comparing the public key instead of signing and verifying a challenge
