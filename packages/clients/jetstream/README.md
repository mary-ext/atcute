# @atcute/jetstream

lightweight Jetstream subscriber for AT Protocol.

```sh
npm install @atcute/jetstream
```

this package handles filtering, validation, and resuming for
[Jetstream v2](https://bsky.network/docs/jetstream/).

for the relay firehose and other subscriptions, see `@atcute/subscription-client`.

## usage

### subscribing to events

```ts
import { AppBskyFeedPost } from '@atcute/bluesky';
import { subscribeEvents } from '@atcute/jetstream';

const events = subscribeEvents({
	service: 'https://jetstream.us-east.bsky.network',
	collections: [AppBskyFeedPost],
	kinds: ['commit'],
});

for await (const event of events) {
	if (event.operation === 'create') {
		console.log(event.uri, event.record.text);
	}
}
```

the connection opens when iteration starts and closes when it ends.

### filtering

```ts
const events = subscribeEvents({
	service: 'https://jetstream.us-east.bsky.network',
	collections: [AppBskyFeedPost, 'app.bsky.feed.like', 'app.bsky.graph.*'],
	dids: ['did:plc:z72i7hdynmk6r22z27h6tvur'],
	kinds: ['commit', 'account'],
});
```

records are validated for collections given as a schema. invalid ones are skipped, use
`onInvalidRecord` to handle them.

`collections` only applies to commits, use `kinds` to leave out other events.

`dids` can be changed while subscribed. an empty array pauses the subscription until the next
update:

```ts
events.update({ dids: [...dids, 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'] });
```

> [!NOTE]  
> Bluesky's servers currently reject requests with more than around 150 DIDs.

### handling events

```ts
for await (const event of events) {
	switch (event.kind) {
		case 'commit': {
			if (event.operation === 'delete') {
				await deleteRecord(event.uri);
			} else {
				await putRecord(event.uri, event.cid, event.record);
			}
			break;
		}
		case 'identity': {
			await refreshIdentity(event.did);
			break;
		}
		case 'account': {
			await updateAccount(event.did, event.account);
			break;
		}
		case 'sync': {
			await deleteAllRecords(event.did);
			break;
		}
	}
}
```

`sync` means that a repository went out of sync. all of its records are sent again afterwards, with
`resync` as the operation since they aren't new. the ones that aren't sent no longer exist.

### resuming from a cursor

save the cursor of each event, and pass it back after a restart:

```ts
const events = subscribeEvents({
	service: 'https://jetstream.us-east.bsky.network',
	cursor: await loadCursor(),
});

for await (const event of events) {
	await db.transaction(async (tx) => {
		await processEvent(tx, event);
		await saveCursor(tx, event.cursor);
	});
}
```

some events are redelivered, so process them idempotently.

to save less often, use the cursor of the subscription. it also moves while there are no events,
which keeps it from expiring on rarely used collections:

```ts
setInterval(() => saveCursor(events.cursor), 5_000);
```

this considers an event processed once the next one is requested. if you process them concurrently,
keep track of the cursor yourself.

servers only go back so far, 36 hours in the case of Bluesky's. anything older is skipped, use
`onInfo` to find out:

```ts
const events = subscribeEvents({
	service: 'https://jetstream.us-east.bsky.network',
	cursor: await loadCursor(),
	onInfo(info) {
		if (info.name === 'OutdatedCursor') {
			scheduleBackfill();
		}
	},
});
```

### using multiple servers

pass an array to switch to another server when one is unreachable:

```ts
const events = subscribeEvents({
	service: ['https://jetstream.us-east.bsky.network', 'https://jetstream.us-west.bsky.network'],
});
```

cursors work on any server, but switching redelivers the last 10 seconds.

### handling errors

subscriptions reconnect after a disconnect or a temporary server error. other errors are thrown:

- `SubscriptionError`: the server rejected the request
- `ProtocolError`: the server sent a malformed frame

use `recover` to override this:

```ts
const events = subscribeEvents({
	service: 'https://jetstream.us-east.bsky.network',
	recover(err, { attempt }) {
		if (attempt >= 10) {
			// give up
			return false;
		}
	},
	onInterrupt(err, { delay }) {
		console.warn(`reconnecting in ${delay}ms`, err);
	},
});
```

see [`@atcute/subscription-client`](../subscription-client) for more on slow consumers and dead
connections.

### stopping the subscription

break out of the loop, or call `close()` to end it from elsewhere:

```ts
process.once('SIGTERM', () => events.close());
```

or pass an `AbortSignal` to reject iteration with its reason:

```ts
const events = subscribeEvents({ service, signal: AbortSignal.timeout(10_000) });
```
