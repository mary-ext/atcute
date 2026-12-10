---
'@atcute/repo': major
---

replace ad-hoc `Error` throws with typed `RepoError` subclasses (`InvalidMstKeyError`,
`InvalidMstNodeError`, `MissingBlockError`, `BlockMismatchError`, `VisitedCidError`,
`InvalidProofError`, `CommitVerificationError`, `InvalidSwapError`)
