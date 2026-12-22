---
'@atcute/oauth-browser-client': patch
---

stop `OAuthUserAgent#handle()` from sending the access token and a DPoP proof to other origins when
given an absolute or protocol-relative URL

such requests now go out without credentials.
