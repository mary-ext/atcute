---
'@atcute/labeler': patch
---

fix a memory leak when a subscriber leaves, or the label store fails, right as `subscribeLabels()`
switches from backfill to live events
