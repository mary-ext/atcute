# @atcute/labeler

label signing and serving for AT Protocol labelers.

```sh
npm install @atcute/labeler
```

this package provides label signing and implementations of `com.atproto.label.subscribeLabels` and
`com.atproto.label.queryLabels`.

for interpreting labels in Bluesky clients, see `@atcute/bluesky-moderation`.

## usage

### serving labels

add both endpoints to an `@atcute/xrpc-server` router, with the
[WebSocket adapter](../xrpc-server/#subscriptions) for your runtime:

```ts
import { Labeler } from '@atcute/labeler';

import { P256PrivateKey, parsePrivateMultikey } from '@atcute/crypto';

import { ComAtprotoLabelQueryLabels, ComAtprotoLabelSubscribeLabels } from '@atcute/atproto';
import { XRPCRouter, json } from '@atcute/xrpc-server';
import { createBunWebSocket } from '@atcute/xrpc-server-bun';

const { privateKeyBytes } = parsePrivateMultikey(process.env.SIGNING_KEY!);

const labeler = new Labeler({
	did: 'did:plc:my-labeler',
	signingKey: await P256PrivateKey.importRaw(privateKeyBytes),
	source,
});

const ws = createBunWebSocket();
const router = new XRPCRouter({ websocket: ws.adapter });

router.addSubscription(ComAtprotoLabelSubscribeLabels, {
	handler: ({ params, signal }) => labeler.subscribe({ cursor: params.cursor, signal }),
});

router.addQuery(ComAtprotoLabelQueryLabels, {
	handler: async ({ params }) => json(await labeler.query(params)),
});

export default ws.wrap(router);
```

### storing labels

implement `LabelSource` to read labels from your database. for example, with `node:sqlite`:

```ts
import { DatabaseSync } from 'node:sqlite';

import type { LabelRow, LabelSource } from '@atcute/labeler';

const db = new DatabaseSync('labels.db');

db.exec(`
	create table if not exists labels (
		seq integer primary key autoincrement,
		uri text not null,
		cid text not null default '',
		val text not null,
		neg integer not null default 0,
		cts text not null,
		exp text,
		sig blob,
		unique (uri, cid, val)
	)
`);

const source: LabelSource = {
	getLatestSeq() {
		const row = db.prepare(`select seq from sqlite_sequence where name = 'labels'`).get();
		return Number(row?.seq ?? 0);
	},
	list({ after, limit, uris }) {
		let filter = `seq > ?`;
		const params: (string | number)[] = [after];

		if (uris !== undefined) {
			const matches: string[] = [];

			for (const uri of uris.exact) {
				matches.push(`uri = ?`);
				params.push(uri);
			}
			for (const prefix of uris.prefixes) {
				matches.push(`(uri >= ? and uri < ? || char(0x10ffff))`);
				params.push(prefix, prefix);
			}

			filter += ` and (${matches.join(' or ')})`;
		}

		const rows = db
			.prepare(`select * from labels where ${filter} order by seq limit ?`)
			.all(...params, limit);
		return rows as unknown as LabelRow[];
	},
};
```

> [!IMPORTANT]  
> labels must become visible in `seq` order, or subscribers will miss the late ones. Postgres can
> commit sequence numbers out of order, so hold a lock while inserting, like
> `pg_advisory_xact_lock`.

store `cts` and `exp` as text, since signatures cover their exact formatting.

when migrating an existing labeler, carry over its sequence numbers or continue above them,
otherwise existing subscribers are rejected with `FutureCursor`.

### emitting labels

write to the table, then call `notify()` to wake up subscribers:

```ts
const putLabel = db.prepare(`
	insert or replace into labels (uri, cid, val, neg, cts, exp)
	select :uri, :cid, :val, :neg, :cts, :exp
	where not exists (
		select 1 from labels
		where uri = :uri and cid = :cid and val = :val and neg = :neg and exp is :exp
	)
`);

putLabel.run({
	uri: 'at://did:plc:.../app.bsky.feed.post/3lprcc55bb222',
	cid: '',
	val: 'spam',
	neg: 0,
	cts: new Date().toISOString(),
	exp: null,
});

labeler.notify();
```

this skips labels that are already in place. changed ones replace the previous row under a new
`seq`, which `autoincrement` keeps SQLite from reusing.

to negate a label, set `neg` and use the same `cid`.

`notify()` only reaches subscribers of the same instance. if labels are written by another process,
call it from a Postgres `LISTEN` handler or a timer:

```ts
setInterval(() => labeler.notify(), 1_000);
```

### storing signatures

labels without a `sig` are signed on every read, which is slow with secp256k1 keys. larger labelers
should sign them ahead of time:

```ts
import { fromBytes } from '@atcute/cbor';
import { signLabel } from '@atcute/labeler';

const label = await signLabel('did:plc:my-labeler', { uri, val, cts }, signingKey);

const sig = fromBytes(label.sig);
// -> Uint8Array(64) [...]
```

clear stored signatures after rotating keys. `signingKey` can be omitted if every label has one.

### verifying labels

check a label from another labeler against the `#atproto_label` key in its DID document:

```ts
import { getPublicKeyFromDidController, importPublicKey } from '@atcute/crypto';
import { getAtprotoLabelerVerificationMaterial } from '@atcute/identity';
import { verifyLabel } from '@atcute/labeler';

const material = getAtprotoLabelerVerificationMaterial(didDocument);
const publicKey = await importPublicKey(getPublicKeyFromDidController(material!));

const valid = await verifyLabel(label, publicKey);
```

this only checks the signature, make sure that `label.src` is the labeler you expect.

### shutting down

open subscriptions keep the server alive, abort them with your own signal before closing it:

```ts
const controller = new AbortController();

router.addSubscription(ComAtprotoLabelSubscribeLabels, {
	handler: ({ params, signal }) => {
		return labeler.subscribe({
			cursor: params.cursor,
			signal: AbortSignal.any([signal, controller.signal]),
		});
	},
});

// on shutdown
controller.abort();
```
