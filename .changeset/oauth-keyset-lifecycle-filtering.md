---
'@atcute/oauth-keyset': minor
---

filter out revoked, expired (`exp`), and not-yet-valid (`nbf`) keys in `Keyset#list()`

adds optional `allowRevoked`, `clockTolerance`, and `currentDate` options to `KeySearchOptions`.
