---
'@atcute/tap': major
---

return `null` from `getRepoInfo()` for untracked repositories, instead of throwing

`handle` and `rev` are now optional, which also fixes it throwing for pending repositories.
