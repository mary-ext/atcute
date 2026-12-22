---
'@atcute/identity-resolver-node': patch
---

throw `DidNotFoundError` instead of `FailedHandleResolutionError` when the domain exists but has no
TXT records
