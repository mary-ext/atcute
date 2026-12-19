---
'@atcute/uint8array': patch
---

pass an explicit length to `Buffer#utf8Write` in the Node.js build of `encodeUtf8Into`, which
workerd's `nodejs_compat` requires
