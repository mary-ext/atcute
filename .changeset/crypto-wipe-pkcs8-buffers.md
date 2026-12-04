---
'@atcute/crypto': patch
---

wipe temporary PKCS#8 DER buffers after private key import and export, and return standalone 32-byte
buffers from `exportPrivateKey('raw')`
