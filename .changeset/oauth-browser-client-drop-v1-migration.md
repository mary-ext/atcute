---
'@atcute/oauth-browser-client': major
---

drop the automatic migration of pre-5.0.0 single-key `localStorage` sessions

sessions still stored in the legacy format are no longer read, and their users have to sign in
again.
