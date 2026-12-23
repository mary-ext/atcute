# @atcute/car

## 6.2.2

### Patch Changes

- be4cb94: reject non-minimal and oversized varints in `fromStream()`, matching `fromUint8Array()`
- Updated dependencies [e5794cb]
  - @atcute/cbor@2.3.9

## 6.2.1

### Patch Changes

- a14a003: require `@atcute/cid` 2.3.0 or later
- Updated dependencies [9654644]
- Updated dependencies [85cdd6a]
  - @atcute/uint8array@1.2.2

## 6.2.0

### Minor Changes

- 77d2f1e: add `maxBytes` and `maxBlocks` options to `fromUint8Array()`, `fromStream()`, and
  `carEntryTransform()`
- e70f831: add synchronous `writeCar()` for serializing CAR v1 archives into a single buffer

## 6.1.1

### Patch Changes

- b381ed1: cancel the source stream on `carEntryTransform` read errors to unblock pending writes

## 6.1.0

### Minor Changes

- a9e0daf: verify blocks against their CIDs when reading, throwing `CarBlockMismatchError` on a
  mismatch.

  pass `{ verifyBlocks: false }` to skip verification; use `verifyBlock()` to check individual
  blocks

### Patch Changes

- Updated dependencies [e29181b]
- Updated dependencies [c91a5f3]
- Updated dependencies [98b5e57]
- Updated dependencies [1a816ca]
  - @atcute/cbor@2.3.8
  - @atcute/cid@2.5.0
  - @atcute/uint8array@1.2.0

## 6.0.2

### Patch Changes

- 31a3a0b: drop sourcemaps and raw source files from publish
- Updated dependencies [31a3a0b]
  - @atcute/varint@2.0.1
  - @atcute/uint8array@1.1.3
  - @atcute/cbor@2.3.5
  - @atcute/cid@2.4.2

## 6.0.1

### Patch Changes

- 53b7f47: reject blocks whose declared length is smaller than a cid
- 307f10d: skip zero-length chunks in the streaming reader instead of misreading them
- fb8b1e8: allow the sync reader to be iterated more than once
- 07da59d: reject overlong varints in the streaming reader
- 2501e17: faster streaming reads by avoiding per-byte and per-block copies
- ef3624b: faster writes by encoding the length prefix in place
- Updated dependencies [5cbefa3]
- Updated dependencies [09edf9d]
- Updated dependencies [ff1bb77]
- Updated dependencies [0c30865]
  - @atcute/cbor@2.3.4

## 6.0.0

### Major Changes

- 319676a: drop the deprecated `iterate()` method from `SyncCarReader`

  iterate the reader directly with `for..of`, or call `reader[Symbol.iterator]()` for a manual
  iterator.

  ```ts
  // before
  for (const block of reader.iterate()) {
  }

  // after
  for (const block of reader) {
  }
  ```

## 5.1.2

### Patch Changes

- d174298: mark some dependencies as peer dependencies to avoid breakages in the future.
- Updated dependencies [d174298]
  - @atcute/cbor@2.3.3

## 5.1.1

### Patch Changes

- 4bd4ff0: slightly faster varint decoding

  avoid using subarrays here

- ab76dda: remove sync reader indirection
- Updated dependencies [a891529]
- Updated dependencies [4bd4ff0]
- Updated dependencies [4bd4ff0]
- Updated dependencies [fe963f8]
- Updated dependencies [441b28a]
- Updated dependencies [4bd4ff0]
- Updated dependencies [ffc3f54]
  - @atcute/cbor@2.3.2
  - @atcute/varint@2.0.0
  - @atcute/uint8array@1.1.1
  - @atcute/cid@2.4.1

## 5.1.0

### Minor Changes

- 0795806: update to DASL spec 2025-10-20
  - remove support for empty CIDs (zero-length digests), which were removed from the spec
  - reject `Infinity` values in CBOR encoder (in addition to `NaN`)
  - optimize streamed CAR reader by removing buffer concatenation for CID reads

### Patch Changes

- Updated dependencies [0795806]
  - @atcute/cid@2.4.0
  - @atcute/cbor@2.3.0

## 5.0.0

### Major Changes

- 5176725: remove AT Protocol repository reader

  the addition of `@atcute/mst` into the atcute family of packages has put `@atcute/car` in a weird
  spot, we can't have `@atcute/car` depend on `@atcute/mst` because we've already done the reverse
  to test `@atcute/mst`'s functionalities.

  if you need this functionality back, use `@atcute/repo`.

  this does mean that we are skipping the stable release of v4, and straight into v5.

### Minor Changes

- 5176725: add `writeCarStream` for writing CAR archives

### Patch Changes

- Updated dependencies [b76bc11]
  - @atcute/cid@2.2.6

## 3.1.3

### Patch Changes

- 4653fe5: memoize toString results
- Updated dependencies [5bbd5be]
- Updated dependencies [4653fe5]
- Updated dependencies [bd7df47]
  - @atcute/cbor@2.2.7
  - @atcute/cid@2.2.5

## 3.1.2

### Patch Changes

- b30da0e: add `declarationMap` to tsconfig
- Updated dependencies [4393144]
- Updated dependencies [b30da0e]
  - @atcute/cbor@2.2.6
  - @atcute/uint8array@1.0.5
  - @atcute/varint@1.0.3
  - @atcute/cid@2.2.4

## 3.1.1

### Patch Changes

- bea36b2: allow `RepoReader.fromStream` to work even if `await using` is not supported by host
  environment.

## 3.1.0

### Minor Changes

- 7324d11: reorganized the exported functions, the new exports should be inline with other utility
  packages from atcute.

  normally this would be considered a breaking change, but because the change doesn't exactly change
  any of the API, I've decided to turn this into a minor change.

  to migrate, you'd need to change your imports from `@atcute/car` to `@atcute/car/v4` subpath.

  ```ts
  // before (v3)
  import { readCar, iterateAtpRepo } from '@atcute/car';

  // read AT Protocol repository exports
  for (const entry of iterateAtpRepo(buffer)) {
  	entry;
  	// ^? RepoEntry { ... }
  }

  // read generic CAR archives
  {
  	const car = readCar(buffer);
  	const header = car.header;

  	for (const entry of car.iterate()) {
  		entry;
  		// ^? CarEntry { ... }
  	}
  }
  ```

  ```ts
  // after (v4)
  import { CarReader, RepoReader } from '@atcute/car/v4';

  // alternatively
  import * as CarReader from '@atcute/car/v4/car-reader';
  import * as RepoReader from '@atcute/car/v4/repo-reader';

  // read AT Protocol repository exports
  {
  	for (const entry of RepoReader.fromUint8Array(buffer)) {
  		entry;
  		// ^? RepoEntry { ... }
  	}
  }

  // read generic CAR archives
  {
  	const car = CarReader.fromUint8Array(buffer);
  	const header = car.header;

  	// use for..of on `car` directly, `.iterate()` is deprecated
  	for (const entry of car) {
  		entry;
  		// ^? CarEntry { ... }
  	}
  }
  ```

- 150edc2: add streaming support for `CarReader` and `RepoReader`, which should allow for efficient
  reading of CAR archives.

  ```ts
  import { CarReader, RepoReader } from '@atcute/car/v4';

  // read AT Protocol repository exports
  {
  	await using repo = RepoReader.fromStream(stream);

  	for await (const entry of repo) {
  		entry;
  		// ^? RepoEntry { collection: 'app.bsky.feed.post', rkey: '3lprcc55bb222', ... }
  	}

  	repo.missingBlocks;
  	//   ^? []
  }

  // read generic CAR archives
  {
  	await using car = CarReader.fromStream(stream);

  	const roots = await car.roots();

  	for await (const entry of car) {
  		entry;
  		// ^? CarEntry { cid: CidLink {}, bytes: Uint8Array {}, ... }
  	}
  }
  ```

  please note that the reference PDS implementation does not yet support the Sync v1.1 proposal,
  which would enable more efficient streaming. additionally, some PDSes may send valid but heavily
  out-of-order archives that could impact streaming performance.

- 074a818: adds `RepoReader.repoEntryTransform` and `CarReader.carEntryTransform` functions for
  conveniently piping a readable stream into archive entries.

  ```ts
  import { RepoReader } from '@atcute/car/v4';

  const response = await fetch('https://example.com/xrpc/com.atproto.sync.getRepo?did=...');

  const entries = response.body!.pipeThrough(RepoReader.repoEntryTransform());
  for await (const entry of entries) {
  	entry;
  	// ^? RepoEntry { ... }
  }
  ```

  thanks [@nperez0111](https://github.com/nperez0111) for this contribution!

## 3.0.5

### Patch Changes

- @atcute/cbor@2.2.4
- @atcute/cid@2.2.3

## 3.0.4

### Patch Changes

- Updated dependencies [e55a918]
- Updated dependencies [b6ea3f3]
  - @atcute/cid@2.2.2
  - @atcute/cbor@2.2.3

## 3.0.3

### Patch Changes

- Updated dependencies [9ea1e46]
- Updated dependencies [fce1e2c]
- Updated dependencies [745e12b]
  - @atcute/cbor@2.2.2

## 3.0.2

### Patch Changes

- Updated dependencies [3972bbf]
  - @atcute/cbor@2.2.1
  - @atcute/cid@2.2.1

## 3.0.1

### Patch Changes

- ec3f93f: incorrect error description for digest type

## 3.0.0

### Major Changes

- 39da00a: return offsets for CAR headers

  CAR reader will now return start and end ranges for the header. Breaking change as we're no longer
  returning `roots` directly.

- f779d63: store CarEntry into BlockMap

  should make it possible to seek to a certain atproto record at a later time.

### Minor Changes

- 3a5c1fc: yield positions of each CAR entries

  `entryStart`, `entryEnd`, `cidStart`, `cidEnd`, `bytesStart` and `bytesEnd` are now yielded by
  `readCar` function, making it possible to seek to a certain offset at a later time.

### Patch Changes

- 377aadf: skip using varint for CID decode
- 3eb22b9: remove redundant bound checking
- 513beb8: allow empty CIDs
- Updated dependencies [4e678dd]
- Updated dependencies [e56e6df]
- Updated dependencies [fdfd8a8]
- Updated dependencies [73a8c32]
- Updated dependencies [e446f57]
- Updated dependencies [c30d2eb]
  - @atcute/cid@2.2.0
  - @atcute/cbor@2.2.0

## 2.1.0

### Minor Changes

- 1468b42: expose more functions as public API
