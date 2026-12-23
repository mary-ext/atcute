# @atcute/repo

## 3.0.2

### Patch Changes

- 97faf8a: drop the internal `encodeKey()` export from `@atcute/repo/mst`, which was missing from
  its type declarations
- Updated dependencies [be4cb94]
- Updated dependencies [e5794cb]
- Updated dependencies [438ffd1]
  - @atcute/car@6.2.2
  - @atcute/cbor@2.3.9
  - @atcute/crypto@3.1.1

## 3.0.1

### Patch Changes

- f32689c: require `@atcute/cbor` 2.2.7 or later
- Updated dependencies [a14a003]
- Updated dependencies [9654644]
- Updated dependencies [85cdd6a]
  - @atcute/car@6.2.1
  - @atcute/uint8array@1.2.2

## 3.0.0

### Major Changes

- e70f831: update `fromUint8Array()` and `verifyRecord()` signatures and return values

  - `fromUint8Array()` now returns a `SyncRepoReader` with commit metadata, indexed blocks, and lazy
    MST access instead of a bare generator
  - `verifyRecord()` now requires `publicKey` (pass `null` explicitly to skip signature
    verification), returns `cid` as a `CidLink`, and includes `bytes`, `commit`, and `commitCid`
  - drop internal `readEntry()` and `walkMstEntries()` exports

  ```ts
  // before
  const { cid, record } = await verifyRecord({ did, collection, rkey, carBytes });

  // after
  const { cid, record, commit } = await verifyRecord({
  	did,
  	collection,
  	rkey,
  	publicKey: null,
  	carBytes,
  });
  cid.$link;
  ```

- e70f831: replace ad-hoc `Error` and `CarBlockMismatchError` throws with typed `RepoError`
  subclasses

### Minor Changes

- e70f831: add commit codec/signing helpers, write staging, proof CAR builders, and preorder CAR
  exporters

  ```ts
  import { prepareCommit } from '@atcute/repo/writer';

  const prepared = await prepareCommit({
  	did,
  	rev,
  	prevData: currentCommit?.data ?? null,
  	blocks: blockSource,
  	writes: [{ action: 'create', collection: 'app.bsky.feed.post', rkey: '3k...', record }],
  	signer: privateKey,
  });
  ```

- 79ac107: limit in-memory CARs to 4 GiB; use `fromStream()` for larger archives
- e70f831: add `verifyRepo()`, `verifyRecordProof()`, `verifyInductiveCommit()`, and
  `readCommitOps()`

  ```ts
  import { verifyRecordProof } from '@atcute/repo/verify';

  const result = await verifyRecordProof({ did, collection, rkey, carBytes, publicKey });
  if (result.status === 'present') {
  	result.record;
  }
  ```

- e70f831: consolidate MST utilities into `@atcute/repo` (replacing `@atcute/mst`), adding sync and
  async MST implementations, block storage primitives, and subpath exports

  ```ts
  import { Mst } from '@atcute/repo/mst/sync';

  const tree = Mst.open(blockSource, commit.data);
  const {
  	root,
  	tree: next,
  	newBlocks,
  } = tree.apply([{ action: 'set', key: 'app.bsky.feed.post/3k...', value: newCid }]);
  ```

- 449751b: add `commit()` to `fromStream()` and dispose the underlying CAR stream and buffers on
  `dispose()`

### Patch Changes

- 449751b: lazily cache `RepoEntry.record` instead of re-decoding CBOR on each access
- e70f831: harden readers and decoders against MST cycles, shared subtrees, excessive depth,
  non-DAG-CBOR CIDs, and non-tag-42 link or non-byte CBOR fields; preserve stray record blocks in
  `fromStream()` when multiple keys share a record CID
- 449751b: drop unused `@atcute/lexicons` dependency
- Updated dependencies [77d2f1e]
- Updated dependencies [e70f831]
- Updated dependencies [864b44e]
  - @atcute/car@6.2.0
  - @atcute/crypto@3.1.0

## 2.0.0

### Major Changes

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
- Updated dependencies [ef37fc5]
  - @atcute/crypto@3.0.0
  - @atcute/lexicons@3.0.0

## 1.1.1

### Patch Changes

- cdd949b: replace the inlined queue with `@mary-ext/ds-queue`

## 1.1.0

### Minor Changes

- a7a2054: accept skipping block verification in readers.

### Patch Changes

- a7a2054: index blocks by their digest instead of CID strings, speeding up repository reads
- d36360e: require `@atcute/cid` 2.5.0 or later
- a7a2054: reject blocks whose contents do not match their CID
- Updated dependencies [a9e0daf]
- Updated dependencies [e29181b]
- Updated dependencies [c91a5f3]
- Updated dependencies [98b5e57]
- Updated dependencies [269a06c]
- Updated dependencies [778254e]
- Updated dependencies [9cdce4b]
- Updated dependencies [d99ee7a]
- Updated dependencies [1a816ca]
  - @atcute/car@6.1.0
  - @atcute/cbor@2.3.8
  - @atcute/cid@2.5.0
  - @atcute/mst@1.1.1
  - @atcute/uint8array@1.2.0

## 1.0.2

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/lexicons@2.0.2
  - @atcute/crypto@2.4.2
  - @atcute/uint8array@1.1.3
  - @atcute/cbor@2.3.5
  - @atcute/car@6.0.2
  - @atcute/cid@2.4.2
  - @atcute/mst@1.0.2

## 1.0.1

### Patch Changes

- f1a35e4: accept car archives that declare more than one root, reading the repository from the
  first root as the spec allows
- 144f9e3: bound mst traversal depth and node entry counts to reject hostile car archives that would
  otherwise exhaust the stack or amplify processing cost
- 836f44b: validate mst node key prefix lengths, prefix compaction, and sort order while reading,
  rejecting malformed nodes instead of yielding corrupt keys
- ff9eb3b: reject records whose repo path is not a valid `<collection>/<record-key>` pair instead of
  splitting on the first slash
- bf8f0ce: verify a record's inclusion by descending only the proof path to its key, instead of
  walking and hashing the entire tree
- Updated dependencies [53b7f47]
- Updated dependencies [307f10d]
- Updated dependencies [fb8b1e8]
- Updated dependencies [07da59d]
- Updated dependencies [2501e17]
- Updated dependencies [ef3624b]
- Updated dependencies [5cbefa3]
- Updated dependencies [09edf9d]
- Updated dependencies [ff1bb77]
- Updated dependencies [0c30865]
- Updated dependencies [c1cf758]
  - @atcute/car@6.0.1
  - @atcute/cbor@2.3.4
  - @atcute/lexicons@2.0.1

## 1.0.0

### Patch Changes

- Updated dependencies [319676a]
- Updated dependencies [d64ddf1]
  - @atcute/car@6.0.0
  - @atcute/lexicons@2.0.0

## 0.1.5

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [d174298]
- Updated dependencies [87c00bb]
- Updated dependencies [8b6c404]
  - @atcute/car@5.1.2
  - @atcute/cbor@2.3.3
  - @atcute/mst@1.0.1
  - @atcute/lexicons@1.3.1

## 0.1.4

### Patch Changes

- 2287359: fix streaming reader losing records when multiple MST entries reference the same CID

## 0.1.3

### Patch Changes

- Updated dependencies [812b68e]
- Updated dependencies [194a382]
  - @atcute/crypto@2.4.0
  - @atcute/mst@1.0.0

## 0.1.2

### Patch Changes

- 9ccc7ef: improve mst key splitting
- Updated dependencies [a891529]
- Updated dependencies [4bd4ff0]
- Updated dependencies [95dfb99]
- Updated dependencies [6e63aab]
- Updated dependencies [fe963f8]
- Updated dependencies [441b28a]
- Updated dependencies [ab76dda]
- Updated dependencies [ffc3f54]
  - @atcute/cbor@2.3.2
  - @atcute/car@5.1.1
  - @atcute/lexicons@1.2.9
  - @atcute/uint8array@1.1.1
  - @atcute/cid@2.4.1

## 0.1.1

### Patch Changes

- 168aa20: export Commit interface
