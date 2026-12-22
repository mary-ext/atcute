---
'@atcute/password-session': patch
---

stop `PasswordSession#handle()` from sending the access token to other origins when given an
absolute or protocol-relative URL

such requests now go out without credentials.
