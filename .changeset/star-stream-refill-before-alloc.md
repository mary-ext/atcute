---
'@atcute/star': patch
---

refill before allocating in `fromStream()` to avoid allocating on EOF and reuse single-chunk reads
across chunk boundaries
