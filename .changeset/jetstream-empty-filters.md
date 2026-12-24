---
'@atcute/jetstream': major
---

stop treating empty filters as matching everything

`dids: []` now waits for an update, while `collections: []` and `kinds: []` throw. omit them to
match everything.
