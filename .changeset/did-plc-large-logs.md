---
'@atcute/did-plc': patch
---

allow logs of up to 8 MiB in `PlcClient#getAuditLog()` and `PlcClient#getOperationLog()`, instead of
failing past 64 KiB
