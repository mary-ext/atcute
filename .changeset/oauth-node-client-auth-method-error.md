---
'@atcute/oauth-node-client': patch
---

throw `AuthMethodUnsatisfiableError` when client authentication can no longer be satisfied and
delete the unusable session on `restore()`
