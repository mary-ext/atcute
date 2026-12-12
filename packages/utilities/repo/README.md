# @atcute/repo

AT Protocol repository, MST, commit, and proof utilities.

```sh
npm install @atcute/repo
```

this package reads and exports repository CAR archives, reads and modifies Merkle Search Trees
(MST), builds and signs commits, and verifies record proofs and Sync v1.1 `#commit` events.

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
import { fromUint8Array, verifyCommitSignature } from '@atcute/repo';

const repo = fromUint8Array(buffer);

repo.commit.did;
repo.commit.rev;

// verify the commit signature without re-parsing the CAR
await verifyCommitSignature(repo.commit, publicKey);

// iterate all records
for (const entry of repo) {
	entry;
	// ^? RepoEntry { collection: 'app.bsky.feed.post', rkey: '3lprcc55bb222', ... }
}

// or query the indexed MST directly for a single record or collection slice
const profileCid = repo.tree.get('app.bsky.actor.profile/self');
for (const [key, cid] of repo.tree.entries({ prefix: 'app.bsky.feed.post/' })) {
	const rawBytes = repo.blocks.get(cid);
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

`Mst` is a read-only handle over a `SyncBlockSource` (or an in-memory `BlockMap`). `apply()` applies
a batch of writes without mutating the handle or underlying store, returning the new root CID, an
updated handle backed by an overlay of `newBlocks`, the newly created node blocks, and the replaced
node CIDs:

```ts
import { Mst } from '@atcute/repo/mst/sync';

const tree = Mst.open(blockSource, commit.data);

const recordCid = tree.get('app.bsky.feed.post/3k...');

const {
	root,
	tree: next,
	newBlocks,
	removedNodes,
} = tree.apply([
	{ action: 'set', key: 'app.bsky.feed.post/3k...', value: newCid },
	{ action: 'delete', key: 'app.bsky.feed.post/old' },
]);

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

by default, reads hash every block against its CID and every key to verify its MST height. for
already-verified storage, you can opt out of both:

```ts
const tree = Mst.open(blockSource, commit.data, { verifyBlocks: false, trusted: true });
```

for async block sources, `AsyncMst` from `@atcute/repo/mst/async` mirrors the same API and batches
concurrent reads through `AsyncBlockSource.getMany` when available:

```ts
import { AsyncMst } from '@atcute/repo/mst/async';

const tree = AsyncMst.open(asyncBlockSource, commit.data);
const [profile, post] = await Promise.all([
	tree.get('app.bsky.actor.profile/self'),
	tree.get('app.bsky.feed.post/3k...'),
]);
```

for bulk imports or rebuilds from pre-sorted entries, `buildMstFromEntries` builds a tree in a
single pass:

```ts
import { buildMstFromEntries } from '@atcute/repo/mst';

const { root, blocks } = buildMstFromEntries(sortedEntries);
```

### preparing, signing, and exporting commits

`prepareCommit` stages writes, signs and encodes the commit, and includes the commit block in both
`newBlocks` (for persistence) and `relevantBlocks` (for firehose CAR payloads). it accepts either a
`SyncBlockSource` or an `AsyncBlockSource`:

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

// persist prepared.newBlocks and prune prepared.removedNodes / prepared.removedLeaves
// serialize firehose commit CAR:
const carBytes = prepared.relevantBlocks.toCar([prepared.cid]);
```

if you need to keep block reads and database transactions synchronous without `await` (for example,
with synchronous SQLite APIs), stage writes synchronously with `stageWrites` and sign separately:

```ts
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
	for (const [blockCid, blockBytes] of staged.newBlocks) {
		putBlock(blockCid.$link, blockBytes);
	}
	for (const oldCid of staged.removedNodes) {
		deleteBlock(oldCid.$link);
	}
	updateHead(cid.$link, commit.rev);
})();

staged.relevantBlocks.set(cid, bytes);

const carBytes = staged.relevantBlocks.toCar([cid]);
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

to stream a full repository CAR in preorder (commit, then MST nodes in preorder with each record
immediately after its entry), use `exportRepoCar` or `exportRepoCarAsync`:

```ts
import { exportRepoCar } from '@atcute/repo/writer';

for (const chunk of exportRepoCar({ blocks: blockSource, commitCid })) {
	output.write(chunk);
}
```

### verification

#### single record proofs

use `verifyRecordProof` to verify either inclusion or proven exclusion from a `getRecord` CAR
(missing path nodes or record blocks throw `MissingBlockError` rather than reporting absence):

```ts
import { verifyRecordProof } from '@atcute/repo/verify';

const result = await verifyRecordProof({
	collection: 'app.bsky.feed.post',
	rkey: '3lprcc55bb222',
	carBytes,
	publicKey,
	did: 'did:plc:...',
});

if (result.status === 'present') {
	result.cid;
	result.record;
	result.commit;
} else {
	// cryptographically proven absent under result.commit
}
```

if you only want present records and prefer throwing `InvalidProofError` on absence, use
`verifyRecord`:

```ts
import { verifyRecord } from '@atcute/repo/verify';

const { cid, bytes, record, commit, commitCid } = await verifyRecord({
	collection: 'app.bsky.feed.post',
	rkey: '3lprcc55bb222',
	carBytes,
	publicKey,
	did: 'did:plc:...',
});
```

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
