# @atcute/repo

AT Protocol repository, MST, commit, and proof utilities.

```sh
npm install @atcute/repo
```

this package reads repository CAR exports, reads and modifies Merkle Search Trees (MST), builds and
signs commits, and verifies record proofs and Sync v1.1 `#commit` events.

## usage

### reading repository exports

#### streaming usage

> [!NOTE]  
> PDS implementations may not emit blocks in the order specified by [Sync v1.1][sync-1.1]. the
> streaming reader compensates by buffering out-of-order blocks internally, so memory usage may be
> higher than expected.

[sync-1.1]: https://github.com/bluesky-social/proposals/blob/main/0006-sync-iteration/README.md

```ts
import { fromStream } from '@atcute/repo';

await using repo = fromStream(stream);

// inspect the root commit before or after iterating
const { commit, cid } = await repo.commit();

for await (const entry of repo) {
	entry;
	// ^? RepoEntry { collection: 'app.bsky.feed.post', rkey: '3lprcc55bb222', ... }
}

repo.missingBlocks;
//   ^? []
```

for runtimes without `await using`, wrap iteration in
`try { ... } finally { await repo.dispose(); }`.

#### sync usage

```ts
import { fromUint8Array } from '@atcute/repo';

const repo = fromUint8Array(buffer);

repo.commit.did;
repo.commit.rev;

for (const entry of repo) {
	entry;
	// ^? RepoEntry { collection: 'app.bsky.feed.post', rkey: '3lprcc55bb222', ... }
}
```

#### transform streams

for piping CAR byte streams directly into `RepoEntry` objects:

```ts
import { repoEntryTransform } from '@atcute/repo';

const { readable, writable } = repoEntryTransform();

response.body.pipeTo(writable);

for await (const entry of readable) {
	console.log(entry.collection, entry.rkey);
}
```

### working with MSTs

`Mst` reads blocks from a `SyncBlockSource` (or an in-memory `BlockMap`). mutations return a new
handle with newly created nodes staged in memory; use `diff()` to collect blocks to persist and
obsolete nodes to prune:

```ts
import { Mst } from '@atcute/repo/mst/sync';

const tree = Mst.open(blockSource, commit.data);

const recordCid = tree.get('app.bsky.feed.post/3k...');

const next = tree.set('app.bsky.feed.post/3k...', newCid).delete('app.bsky.feed.post/old');

const { newBlocks, removedNodes, ops } = tree.diff(next);

// range query (e.g. newest-first pagination for a collection)
for (const [key, cid] of next.entries({
	prefix: 'app.bsky.feed.post/',
	lt: cursor ? `app.bsky.feed.post/${cursor}` : undefined,
	reverse: true,
	limit: 50,
})) {
	// ...
}
```

on long-lived handles, call `next.clearStaged()` after persisting `newBlocks` to release staged
nodes while keeping the read cache.

for async block sources, `AsyncMst` from `@atcute/repo/mst/async` mirrors the same API and uses
optional `AsyncBlockSource.getMany` to batch parallel reads.

for bulk imports or rebuilds from pre-sorted entries, `buildMstFromEntries` builds a tree in a
single pass:

```ts
import { buildMstFromEntries } from '@atcute/repo/mst';

const { root, blocks } = buildMstFromEntries(sortedEntries);
```

### preparing and signing commits

`prepareCommit` stages writes, signs and encodes the commit, and includes the commit block in both
`newBlocks` (for persistence) and `relevantBlocks` (for firehose CAR payloads). it accepts either a
`SyncBlockSource` or an `AsyncBlockSource`:

```ts
import * as CAR from '@atcute/car';
import { prepareCommit } from '@atcute/repo/writer';

const prepared = await prepareCommit({
	did,
	rev,
	prevData: currentCommit?.data ?? null,
	blocks: blockSource,
	writes,
	signer: privateKey,
});

// persist prepared.newBlocks and prune prepared.removedNodes / prepared.removedLeaves
// serialize firehose commit CAR:
const carBytes = CAR.writeCar([prepared.cid], prepared.relevantBlocks);
```

if you need to keep block reads and database transactions synchronous without `await` (for example,
with synchronous SQLite APIs), stage writes synchronously with `stageWrites` and sign separately:

```ts
import * as CAR from '@atcute/car';
import { encodeCommit, signCommit } from '@atcute/repo/commit';
import { stageWrites } from '@atcute/repo/writer';

const staged = stageWrites({
	blocks: blockSource,
	prevData: currentCommit.data,
	writes,
});

const commit = await signCommit(
	{ version: 3, did, data: staged.data, rev, prev: null },
	privateKey,
);
const { cid, bytes } = encodeCommit(commit);

db.transaction(() => {
	putBlock(cid.$link, bytes);
	for (const [blockCid, blockBytes] of staged.newBlocks.entries()) {
		putBlock(blockCid.$link, blockBytes);
	}
	for (const oldCid of staged.removedNodes) {
		deleteBlock(oldCid.$link);
	}
	updateHead(cid.$link, commit.rev);
})();

staged.relevantBlocks.set(cid, bytes);

const carBytes = CAR.writeCar([cid], staged.relevantBlocks);
```

to build a CAR proof for a single record (as served by `com.atproto.sync.getRecord`), use
`buildRecordProofCar` or `buildRecordProofCarAsync`:

```ts
import { buildRecordProofCar } from '@atcute/repo/writer';

const proofCar = buildRecordProofCar({
	blocks: blockSource,
	commitBytes,
	collection: 'app.bsky.feed.post',
	rkey: '3lprcc55bb222',
});
```

### verification

#### single record proof

verify a record's inclusion in a repository or proof CAR, with optional commit signature and DID
checks:

```ts
import { verifyRecord } from '@atcute/repo/verify';

const { cid, record, commit } = await verifyRecord({
	collection: 'app.bsky.feed.post',
	rkey: '3lprcc55bb222',
	carBytes,
	publicKey,
	did: 'did:plc:...',
});
```

for verifying inclusion or exclusion directly against an MST root and `SyncBlockSource`, use
`verifyInclusion` and `verifyExclusion`.

#### Sync v1.1 inductive `#commit` events

verify a firehose `#commit` event's commit signature, records, and inductive MST transition from
`prevData`:

```ts
import { verifyInductiveCommit } from '@atcute/repo/verify';

const { commit, cid, ops } = await verifyInductiveCommit({
	blocks: event.blocks,
	ops: event.ops,
	prevData: event.prevData,
	did: event.repo,
	rev: event.rev,
	publicKey,
});
```
