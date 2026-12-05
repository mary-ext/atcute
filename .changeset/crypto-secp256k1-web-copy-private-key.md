---
'@atcute/crypto': patch
---

copy private key bytes in `Secp256k1PrivateKey.importRaw()` and
`Secp256k1PrivateKeyExportable.importRaw()` on web so mutating or wiping the caller's buffer does
not affect the keypair
