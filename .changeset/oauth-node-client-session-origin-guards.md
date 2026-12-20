---
'@atcute/oauth-node-client': patch
---

guard `OAuthSession#handle()` against cross-origin URLs and redirected 401 responses

absolute URLs targeting another origin are forwarded without `Authorization` or `DPoP` headers, and
`401 invalid_token` responses from cross-origin redirects (such as presigned blob URLs) no longer
trigger token refresh or session deletion.
