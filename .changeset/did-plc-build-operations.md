---
'@atcute/did-plc': minor
---

add `buildGenesisOperation()`, `buildUpdateOperation()` and `buildTombstoneOperation()` for creating
operations, and `verifyOperation()` for checking one against the operation it follows

```ts
const unsigned = buildUpdateOperation(lastOperation, () => ({ rotationKeys }));
const operation = await signOperation(unsigned, rotationKey);

await verifyOperation(lastOperation, operation);
```

operations can also be signed by anything with a `sign()` method now, like a hardware key.
