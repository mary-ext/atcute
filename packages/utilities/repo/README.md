# @atcute/repo

AT Protocol repository, MST, commit, and proof utilities.

```sh
npm install @atcute/repo
```

AT Protocol stores user data in repositories containing a Merkle Search Tree (MST) of
`collection/rkey` records. this package reads repository CAR exports, manipulates MSTs over both
sync and async block sources, stages and signs commits, and verifies record proofs and Sync v1.1
`#commit` events.

## usage

### reading repository exports

#### streaming usage

> [!NOTE]  
> PDS implementations may not emit blocks in the order specified by [Sync v1.1][sync-1.1]. the
> streaming reader compensates by buffering out-of-order blocks internally.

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

```ts
import { repoEntryTransform } from '@atcute/repo';

const { readable, writable } = repoEntryTransform();

response.body.pipeTo(writable);

for await (const entry of readable) {
	console.log(entry.collection, entry.rkey);
}
```

### working with MSTs

MST handles only read from a `SyncBlockSource` or `AsyncBlockSource` keyed by `CidLink`. mutations
stage new nodes in memory and return a new immutable handle without touching storage.

```ts
import { Mst } from '@atcute/repo/mst/sync';

const tree = Mst.open(blockSource, commit.data, { verifyBlocks: false });

const recordCid = tree.get('app.bsky.feed.post/3k...');

const next = tree.set('app.bsky.feed.post/3k...', newCid).delete('app.bsky.feed.post/old');

// diff excludes transient intermediate nodes
const { newBlocks, removedNodes, ops } = tree.diff(next);

// reverse range query (e.g. com.atproto.repo.listRecords newest-first pagination)
for (const [key, cid] of next.entries({
	prefix: 'app.bsky.feed.post/',
	lt: cursor ? `app.bsky.feed.post/${cursor}` : undefined,
	reverse: true,
	limit: 50,
})) {
	// ...
}
```

for async storage backends, `AsyncMst` from `@atcute/repo/mst/async` mirrors the same API and
batches parallel reads through optional `AsyncBlockSource.getMany`.

for bulk imports or rebuilds from pre-sorted entries, `buildMstFromEntries` constructs the tree
bottom-up in a single pass:

```ts
import { buildMstFromEntries } from '@atcute/repo/mst';

const { root, blocks } = buildMstFromEntries(sortedEntries);
```

### preparing and signing commits

separating synchronous tree staging (`stageWrites`) from async commit signing (`signCommit`) keeps
synchronous database reads and transactions (SQLite, Durable Objects) free of `await`:

```ts
import * as CAR from '@atcute/car';
import { encodeCommit, signCommit } from '@atcute/repo/commit';
import { stageWrites } from '@atcute/repo/writer';

const staged = stageWrites({
	blocks: sqliteBlockSource,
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

`prepareCommit` combines staging, signing, and encoding in one call and accepts either a
`SyncBlockSource` or an `AsyncBlockSource`:

```ts
import { prepareCommit } from '@atcute/repo/writer';

const prepared = await prepareCommit({
	did,
	rev,
	prevData: currentCommit?.data ?? null,
	blocks: blockSource,
	writes,
	signer: privateKey,
});
```

### verification

#### single record proof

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

#### Sync v1.1 inductive `#commit` events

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
