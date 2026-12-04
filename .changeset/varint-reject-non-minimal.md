---
'@atcute/varint': patch
---

reject non-minimal varints in `decode()` and distinguish truncation, length limits, and safe-integer
overflow errors
