---
'@atcute/did-plc': major
---

replace `validateIncomingOp()` with `assertValidOperation()`, matching what plc.directory accepts

legacy `create` operations and unknown fields are now rejected, and rotation keys are limited to 5
as per the spec. pass the operation being followed to still allow updating identities that already
have more, as long as their rotation keys are left alone.

```ts
// before
validateIncomingOp(operation);

// after
assertValidOperation(operation, lastOperation);
```

it throws an `OperationConstraintError` with a `code`, and unsigned operations can be checked too.
