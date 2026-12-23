# @atcute/did-plc

## 3.0.0

### Major Changes

- 1c69dba: replace `validateIncomingOp()` with `assertValidOperation()`, matching what plc.directory
  accepts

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

- 1c69dba: replace `PlcClient#ping()` with `health()`, which returns the directory's version and
  throws if it's unhealthy or unreachable

  ```ts
  // before
  const ok = await client.ping();

  // after
  const { version } = await client.health();
  ```

- 1c69dba: drop `isAuthorizedForDispute()`, `wrapAtprotoPrefix()`, `wrapHttpPrefix()` and the
  `OperationLog` type

  use `getDisputeCandidates()` to find what a key can dispute.

- 1c69dba: put the operation itself in the `operation` property of errors, instead of its log entry

  `InvalidHashError` now has the listed CID in `cid` and the computed one in `actual`, and
  `PlcClientError.fromResponse()` is gone.

- 1c69dba: send `If-Match` in `PlcClient#submitOperation()`, so that an operation is refused if the
  identity has changed since

  this throws the new `PlcConflictError`. disputes don't follow the latest operation, so they have
  to say which one they're replacing:

  ```ts
  await client.submitOperation(did, dispute, { ifMatch: head.cid });
  ```

- 1c69dba: throw `InvalidResponseError` from `PlcClient` on malformed responses, instead of errors
  from valibot and `@atcute/util-fetch`

  the original error is still available as its `cause`.

- 1c69dba: rename exports to say what they're for, and use plain arrays for logs instead of tuples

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

- 1c69dba: replace `processIndexedEntryLog()` and `processIndexedEntry()` with `verifyAuditLog()`
  and `verifyNextEntry()`

  ```ts
  // before
  const { canonical } = await processIndexedEntryLog(did, logs);

  const head = canonical.at(-1);
  if (head && head.operation.type !== 'plc_tombstone') {
  	const { rotationKeys } = normalizeOp(head.operation);
  }

  // after
  const { canonical, head, data } = await verifyAuditLog(did, logs);

  if (data !== null) {
  	const { rotationKeys } = data;
  }
  ```

  `verifyNextEntry()` computes the CID by itself, and returns `canonical` in place of `ops`. both
  now reject entries that aren't in order of time or belong to another DID, and `verifyAuditLog()`
  rejects empty logs and wrong `nullified` flags.

### Minor Changes

- 1c69dba: add `buildGenesisOperation()`, `buildUpdateOperation()` and `buildTombstoneOperation()`
  for creating operations, and `verifyOperation()` for checking one against the operation it follows

  ```ts
  const unsigned = buildUpdateOperation(lastOperation, () => ({ rotationKeys }));
  const operation = await signOperation(unsigned, rotationKey);

  await verifyOperation(lastOperation, operation);
  ```

  operations can also be signed by anything with a `sign()` method now, like a hardware key.

- 1c69dba: add `PlcClient#export()` for listing operations across all identities
- 1c69dba: add a `headers` option to `PlcClient` and its methods, and response `headers` to
  `PlcClientError`
- 76a646e: add `diffOperationData()` for listing what changed between two operations

  ```ts
  const changes = diffOperationData(extractOperationData(prev), extractOperationData(next));
  // -> [{ field: 'alsoKnownAs', type: 'updated', prev: 'at://alice.test', next: 'at://bob.test' }]
  ```

- 1c69dba: add `expiresAt` to the candidates returned by `getDisputeCandidates()`
- 1c69dba: add `getOperationCid()`, `extractOperationData()`, `toDocumentData()` and
  `formatDidDocument()` for reading operations
- 1c69dba: add `updateIdentity()` for changing an existing identity

  it verifies the current state, then signs and submits an operation with your changes. fields that
  aren't returned are left as they are.

  ```ts
  import { replaceHandle, updateIdentity } from '@atcute/did-plc';

  await updateIdentity(client, did, rotationKey, (state) => ({
  	alsoKnownAs: replaceHandle(state.alsoKnownAs, 'alice.example.com'),
  }));
  ```

### Patch Changes

- 1c69dba: allow logs of up to 8 MiB in `PlcClient#getAuditLog()` and `PlcClient#getOperationLog()`,
  instead of failing past 64 KiB
- 1c69dba: throw `InvalidSignatureError` on malformed signatures instead of `SyntaxError`
- 1c69dba: fix schemas dropping map keys like `constructor`, which made valid operations fail
  verification, and accepting arrays as maps
- 1c69dba: fix `signOperation()` returning an invalid signature when given an operation that's
  already signed
- 1c69dba: fix `defs.sequencedEntry` rejecting every entry by expecting a `nullified` field
- Updated dependencies [e5794cb]
- Updated dependencies [438ffd1]
- Updated dependencies [ad2a340]
- Updated dependencies [fbbe229]
- Updated dependencies [69aff08]
- Updated dependencies [9bb8e93]
  - @atcute/cbor@2.3.9
  - @atcute/crypto@3.1.1
  - @atcute/identity@3.0.2
  - @atcute/lexicons@3.0.2
  - @atcute/multibase@1.2.6
  - @atcute/util-fetch@2.2.0

## 2.0.1

### Patch Changes

- bad3632: limit error response size in `PlcClientError.fromResponse()`
- Updated dependencies [864b44e]
- Updated dependencies [fb66d6e]
  - @atcute/crypto@3.1.0
  - @atcute/identity@3.0.1

## 2.0.0

### Major Changes

- d78a6a4: bump `@atcute/identity` peer dependency to v3
- d78a6a4: bump `@atcute/lexicons` peer dependency to v3

### Patch Changes

- Updated dependencies [80d1dfc]
- Updated dependencies [b8a4c4a]
- Updated dependencies [afabcdd]
- Updated dependencies [e8afd54]
- Updated dependencies [94663d1]
- Updated dependencies [a868927]
- Updated dependencies [f69f007]
- Updated dependencies [ce7674a]
- Updated dependencies [d42bf0e]
- Updated dependencies [6095b5a]
- Updated dependencies [3354667]
- Updated dependencies [60128e2]
- Updated dependencies [8f11ca8]
- Updated dependencies [531e622]
- Updated dependencies [0de94c4]
- Updated dependencies [f074b4f]
- Updated dependencies [f09f8ef]
- Updated dependencies [7c0f27f]
- Updated dependencies [ef37fc5]
  - @atcute/crypto@3.0.0
  - @atcute/identity@3.0.0
  - @atcute/lexicons@3.0.0

## 1.0.2

### Patch Changes

- 60d1a1d: accept `application/did+json` DID document responses.

## 1.0.1

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/multibase@1.2.4
  - @atcute/identity@2.0.1
  - @atcute/lexicons@2.0.2
  - @atcute/crypto@2.4.2
  - @atcute/uint8array@1.1.3
  - @atcute/util-fetch@2.0.1
  - @atcute/cbor@2.3.5
  - @atcute/cid@2.4.2

## 1.0.0

### Major Changes

- 8fca39d: migrate from `@badrap/valita` to `valibot`

  exported schemas are now valibot schemas.

  ```ts
  import * as v from 'valibot';
  import { operation } from '@atcute/did-plc';

  // before
  const result = operation.try(input);

  // after
  const result = v.safeParse(operation, input);
  ```

### Patch Changes

- Updated dependencies [f45af74]
- Updated dependencies [6aa06fb]
- Updated dependencies [1437627]
- Updated dependencies [8d4aebc]
- Updated dependencies [d64ddf1]
- Updated dependencies [ceea6eb]
  - @atcute/identity@2.0.0
  - @atcute/lexicons@2.0.0
  - @atcute/util-fetch@2.0.0

## 0.3.3

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [d174298]
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/cbor@2.3.3
  - @atcute/identity@1.1.5
  - @atcute/lexicons@1.3.1

## 0.3.2

### Patch Changes

- da379ce: optimize did:plc identifier creation
- Updated dependencies [a891529]
- Updated dependencies [b9e9152]
- Updated dependencies [95dfb99]
- Updated dependencies [6e63aab]
- Updated dependencies [fe963f8]
- Updated dependencies [441b28a]
- Updated dependencies [b3d0852]
- Updated dependencies [ffc3f54]
- Updated dependencies [0c56e4b]
  - @atcute/cbor@2.3.2
  - @atcute/multibase@1.1.8
  - @atcute/lexicons@1.2.9
  - @atcute/uint8array@1.1.1
  - @atcute/cid@2.4.1

## 0.3.1

### Patch Changes

- cc1f10d: add proper error handling and tests

## 0.3.0

### Minor Changes

- b01eb65: add `signOperation` and `signTombstone` functions for signing unsigned PLC operations
- b01eb65: add `PlcClient` for interacting with plc.directory API

  includes new types `PlcState` and `SequencedEntry` for API responses

- b01eb65: add `deriveDidFromGenesisOp` to derive did:plc identifier from genesis operation

### Patch Changes

- Updated dependencies [f737494]
  - @atcute/lexicons@1.2.6

## 0.2.0

### Minor Changes

- d12bcb6: loosen validations around PLC operations

  the schemas still contain constraints that are considered a hard requirement, but the soft
  requirements goes to `validateIncomingOp()`, use this if you're trying to check whether the
  operation you're trying to submit would pass or not.

## 0.1.7

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
- Updated dependencies [17c6f4a]
- Updated dependencies [4393144]
- Updated dependencies [b30da0e]
  - @atcute/lexicons@1.2.2
  - @atcute/cbor@2.2.6
  - @atcute/uint8array@1.0.5
  - @atcute/multibase@1.1.6
  - @atcute/identity@1.1.1
  - @atcute/crypto@2.2.5
  - @atcute/cid@2.2.4

## 0.1.6

### Patch Changes

- 1bdc0bd: add new limits for verificationMethods
- 1f7e06e: allow did:key using other key types for verificationMethods
- Updated dependencies [2fe5658]
- Updated dependencies [c1582e0]
  - @atcute/identity@1.0.3

## 0.1.5

### Patch Changes

- Updated dependencies [ede65cf]
  - @atcute/uint8array@1.0.2
  - @atcute/cbor@2.2.4
  - @atcute/cid@2.2.3
  - @atcute/crypto@2.2.2
  - @atcute/multibase@1.1.4

## 0.1.4

### Patch Changes

- Updated dependencies [e55a918]
- Updated dependencies [b6ea3f3]
  - @atcute/cid@2.2.2
  - @atcute/cbor@2.2.3

## 0.1.3

### Patch Changes

- Updated dependencies [9ea1e46]
- Updated dependencies [fce1e2c]
- Updated dependencies [745e12b]
  - @atcute/cbor@2.2.2

## 0.1.2

### Patch Changes

- Updated dependencies [5aedfc5]
- Updated dependencies [3972bbf]
  - @atcute/multibase@1.1.3
  - @atcute/cbor@2.2.1
  - @atcute/cid@2.2.1
  - @atcute/crypto@2.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [4e678dd]
- Updated dependencies [e56e6df]
- Updated dependencies [fdfd8a8]
- Updated dependencies [73a8c32]
- Updated dependencies [e446f57]
- Updated dependencies [c30d2eb]
  - @atcute/cid@2.2.0
  - @atcute/cbor@2.2.0
