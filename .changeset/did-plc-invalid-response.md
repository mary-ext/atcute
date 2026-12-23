---
'@atcute/did-plc': major
---

throw `InvalidResponseError` from `PlcClient` on malformed responses, instead of errors from valibot
and `@atcute/util-fetch`

the original error is still available as its `cause`.
