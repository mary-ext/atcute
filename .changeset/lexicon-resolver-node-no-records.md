---
'@atcute/lexicon-resolver-node': patch
---

throw `AuthorityNotFoundError` instead of `FailedAuthorityResolutionError` when the domain exists
but has no TXT records
