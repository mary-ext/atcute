---
'@atcute/crypto': patch
---

reject P-256 private keys that are out of range or of the wrong length, and public keys that are
hybrid or of the wrong length, in all WebCrypto runtimes instead of leaving it up to the runtime
