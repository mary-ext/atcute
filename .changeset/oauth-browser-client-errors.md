---
'@atcute/oauth-browser-client': major
---

throw `LoginError` on issuer mismatch and `FetchResponseError` on malformed token responses instead
of `TypeError`, and drop the redundant `status` parameter from `FetchResponseError`
