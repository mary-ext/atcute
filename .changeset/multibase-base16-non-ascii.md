---
'@atcute/multibase': patch
---

reject non-ASCII characters in `fromBase16()` on Node.js, some of which were read as valid digits
