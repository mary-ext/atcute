---
'@atcute/xrpc-server': patch
---

propagate caller `AbortSignal` aborts in `ServiceJwtVerifier` instead of turning them into
`DidResolutionFailed`
