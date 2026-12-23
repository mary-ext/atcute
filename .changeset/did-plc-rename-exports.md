---
'@atcute/did-plc': major
---

rename exports to say what they're for, and use plain arrays for logs instead of tuples

| v2                         | v3                           |
| -------------------------- | ---------------------------- |
| `IndexedEntry`             | `AuditEntry`                 |
| `IndexedEntryWithSigner`   | `VerifiedAuditEntry`         |
| `IndexedEntryLog`          | `AuditEntry[]`               |
| `PlcState`                 | `DocumentData`               |
| `defs.indexedEntry`        | `defs.auditEntry`            |
| `defs.indexedEntryLog`     | `defs.auditLog`              |
| `defs.plcState`            | `defs.documentData`          |
| `deriveDidFromGenesisOp()` | `deriveDid()`, now sync      |
| `isSignedOperationValid()` | `verifyOperationSignature()` |
| `normalizeOp()`            | `normalizeOperation()`       |
| `signTombstone()`          | `signOperation()`            |
| `client.getState()`        | `client.getDocumentData()`   |
