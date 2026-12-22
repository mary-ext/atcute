---
'@atcute/identity-resolver': patch
---

ignore case when checking a handle against the one in the DID document in `LocalActorResolver`,
instead of returning `handle.invalid`
