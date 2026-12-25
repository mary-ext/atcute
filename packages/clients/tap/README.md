# @atcute/tap

lightweight Tap client for AT Protocol.

```sh
npm install @atcute/tap
```

this package consumes events from [Tap](https://github.com/bluesky-social/indigo/tree/main/cmd/tap)
over WebSocket or webhooks, and manages the repositories it tracks.

for a live stream without running your own service, see `@atcute/jetstream`.

## usage

### consuming events

```ts
import { AppBskyFeedPost } from '@atcute/bluesky';
import { TapClient } from '@atcute/tap';

const tap = new TapClient({
	service: 'http://localhost:2480',
	adminPassword: process.env.TAP_ADMIN_PASSWORD,
});

const consumer = tap.consume({
	collections: [AppBskyFeedPost],
	async handle(event) {
		if (event.kind === 'identity') {
			await updateAccount(event.did, event.handle, event.status);
		} else if (event.operation === 'delete') {
			await deletePost(event.uri);
		} else {
			await putPost(event.uri, event.cid, event.record);
		}
	},
});

await consumer.done;
```

events are acknowledged when `handle` returns, and retried if it throws.

some events are redelivered, so process them idempotently. don't rely on `event.id` for this, Tap
can reuse them after a restart.

### managing repositories

```ts
await tap.addRepos(['did:plc:z72i7hdynmk6r22z27h6tvur']);

const info = await tap.getRepoInfo('did:plc:z72i7hdynmk6r22z27h6tvur');
// -> { did: 'did:plc:...', handle: 'bsky.app', state: 'active', records: 1234, ... }

await tap.removeRepos(['did:plc:z72i7hdynmk6r22z27h6tvur']);
```

a repository is `active` once its backfill is queued, not when you've processed it. events that are
still queued are also sent after removing it.

resyncs [don't report](https://github.com/bluesky-social/indigo/issues/1561) records that were
deleted in the meantime.

### validating records

records are validated for collections given as a schema. NSIDs and wildcards are accepted as well:

```ts
const consumer = tap.consume({
	collections: [AppBskyFeedPost, 'app.bsky.feed.like', 'app.bsky.graph.*'],
	handle,
	onSkip(skipped) {
		console.warn(`skipped event`, skipped);
	},
});
```

> [!IMPORTANT]  
> invalid records and other collections are skipped, which acknowledges them. Tap won't send these
> again, so include everything from `TAP_COLLECTION_FILTERS`.

`onSkip` is called before acknowledging, throw from it to stop the consumer instead.

to define the handler separately, use `EventFor` to get the type of its events:

```ts
import type { EventFor } from '@atcute/tap';

const collections = [AppBskyFeedPost, AppBskyActorProfile] as const;

const handle = async (event: EventFor<(typeof collections)[number]>) => {
	// ...
};
```

### handling errors

failed events are retried with exponential backoff. return `skip` from `onError` to give up on one:

```ts
const consumer = tap.consume({
	handle,
	onError(err, { event, attempt }) {
		console.error(`failed to handle event`, event, err);

		if (isConstraintError(err) || attempt >= 10) {
			return 'skip';
		}
	},
});
```

until then, Tap holds back live events from the same repository.

the consumer reconnects after a disconnect. `done` rejects with a `TapError` if the password is
wrong or Tap is in webhook mode, and with anything thrown by `onError` or `onSkip`.

### concurrency

up to 16 events are handled at once. changes to the same record stay in order, and identity events
wait for everything else in their repository.

this only applies within a repository. use a transaction if your handler reads and updates data
shared between them, or set `concurrency` to 1.

> [!NOTE]  
> leave `TAP_OUTBOX_PARALLELISM` at 1, Tap sends live events out of order otherwise.

### batching

handle multiple events in a single transaction, which makes backfills a lot faster:

```ts
const consumer = tap.consumeBatches({
	maxSize: 100,
	async handle(events) {
		await db.transaction(async (tx) => {
			for (const event of events) {
				await processEvent(tx, event);
			}
		});
	},
});
```

batches contain what was received while handling the previous one, so they're smaller when there's
less to do. process them in order, as they can have multiple changes to the same record.

events of a failed batch are retried one at a time, `onError` is only called for these.

### using webhooks

```ts
import { createWebhookHandler } from '@atcute/tap';

export const POST = createWebhookHandler({
	adminPassword: process.env.TAP_ADMIN_PASSWORD!,
	collections: [AppBskyFeedPost],
	handle,
	onError(err, { event }) {
		console.error(`failed to handle event`, event, err);
	},
});
```

this returns a function that takes a `Request` and returns a `Response`. retries are left to Tap,
and there's no limit on how many events are handled at once.

### using multiple consumers

Tap splits events between everything that's connected, so only share one between instances of the
same application.

a slow consumer can end up writing an older version of a record after another one wrote a newer one.
the same goes for webhooks. compare `rev` to prevent this:

```ts
await sql`
	insert into posts (uri, rev, text) values (${uri}, ${rev}, ${record.text})
	on conflict (uri) do update set rev = excluded.rev, text = excluded.text
	where posts.rev < excluded.rev
`;
```

mark records as deleted instead of removing them, or an older version could bring them back.

### stopping the consumer

`close()` waits for running handlers and acknowledges their events:

```ts
process.once('SIGTERM', () => consumer.close());
```

Tap only redelivers unacknowledged events after `TAP_RETRY_TIMEOUT`, so exiting without it delays
them after a restart.

or pass an `AbortSignal` to stop right away, which rejects `done` with its reason:

```ts
const consumer = tap.consume({ handle, signal: AbortSignal.timeout(10_000) });
```

### monitoring

```ts
const pending = await tap.getOutboxSize();
const { firehose } = await tap.getCursors();
```

the outbox keeps growing if consumers can't keep up. use `onOpen` and `onInterrupt` to track the
connection.
