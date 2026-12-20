---
'@atcute/uint8array': patch
---

fix `isUtf8LengthInRange` returning `true` for empty strings when `max` is negative, on runtimes
other than Node.js and Bun
