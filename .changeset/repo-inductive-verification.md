---
'@atcute/repo': minor
---

add `verifyRepo()`, `verifyRecordProof()` (distinguishing inclusion, proven absence, and missing
blocks), `verifyInductiveCommit()` for Sync v1.1 `#commit` verification, and `readCommitOps()` for
unverified `#commit` op decoding (all `verify*` functions require `publicKey` or explicit `null`)
