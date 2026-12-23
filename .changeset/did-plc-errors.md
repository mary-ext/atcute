---
'@atcute/did-plc': major
---

put the operation itself in the `operation` property of errors, instead of its log entry

`InvalidHashError` now has the listed CID in `cid` and the computed one in `actual`, and
`PlcClientError.fromResponse()` is gone.
