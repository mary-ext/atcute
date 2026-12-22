---
'@atcute/lexicon-doc': patch
---

stop treating integers without a `minimum` as having a minimum of 0, which rejected negative values
and lexicons defining them, and enforce a `minimum` of 0 or below when there's no `maximum`
