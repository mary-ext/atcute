# @atcute/xrpc-subscription

lightweight XRPC subscription client for AT Protocol.

```sh
npm install @atcute/xrpc-subscription
```

this package handles framing, validation, and reconnection for any subscription lexicon.

for a filtered stream of records as JSON, see `@atcute/jetstream`.

## usage

### subscribing

```ts
import { ComAtprotoSyncSubscribeRepos } from '@atcute/atproto';
import { subscribe } from '@atcute/xrpc-subscription';

const messages = subscribe(ComAtprotoSyncSubscribeRepos, {
	service: 'wss://bsky.network',
});

for await (const message of messages) {
	switch (message.$type) {
		case 'com.atproto.sync.subscribeRepos#commit': {
			console.log('commit', message.repo, message.ops);
			break;
		}
		case 'com.atproto.sync.subscribeRepos#account': {
			console.log('account', message.did, message.active);
			break;
		}
	}
}
```

the connection opens when iteration starts and closes when it ends. unknown and invalid messages are
skipped, use `onInvalidMessage` to log the latter.

### resuming from a cursor

pass `params` as a function to provide the latest cursor on every connection attempt:

```ts
let cursor = await loadCursor();

const messages = subscribe(ComAtprotoSyncSubscribeRepos, {
	service: 'wss://bsky.network',
	params: () => ({ cursor }),
});

for await (const message of messages) {
	await processMessage(message);

	if ('seq' in message) {
		cursor = message.seq;
	}
}
```

reconnections wait until all received messages are processed, so none are skipped. without a cursor,
messages sent while disconnected are missed.

to resume after a restart, save the cursor as well. if your database supports it, do so in the same
transaction as the data.

cursors are specific to a service, save them separately for each one.

### handling errors

subscriptions reconnect after a disconnect or `ConsumerTooSlow`. other errors are thrown:

- `SubscriptionError`: the server sent an error frame
- `ProtocolError`: the server sent a malformed frame
- `ConnectionError`: the connection was lost, and the lexicon has no cursor to resume from

use `recover` to override this, like for replaying everything on `FutureCursor`:

```ts
import { SubscriptionError, subscribe } from '@atcute/xrpc-subscription';

let cursor = await loadCursor();

const messages = subscribe(ComAtprotoLabelSubscribeLabels, {
	service: 'wss://mod.bsky.app',
	params: () => ({ cursor }),
	recover(err, { attempt }) {
		if (err instanceof SubscriptionError && err.error === 'FutureCursor') {
			// or `undefined` for the live tip
			cursor = 0;
			return true;
		}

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

errors returned before the WebSocket upgrade, like `InvalidRequest`, look the same as network errors
and are retried. limit `attempt` to avoid retrying them forever.

if there's another way to tell them apart, use `mapError` to replace the error before it's handled:

```ts
const messages = subscribe(schema, {
	service,
	async mapError(err, { connected, url, signal }) {
		if (!connected && url !== undefined) {
			return (await findRejection(url, signal)) ?? err;
		}

		return err;
	},
});
```

### subscriptions without a cursor

these finish when the server closes the connection normally, and only reconnect if no messages were
received yet. to reconnect regardless, return `true` from `recover`.

### authentication

`service`, `params`, and `headers` can be functions, called on every connection attempt:

```ts
const messages = subscribe(schema, {
	service,
	headers: async () => ({ authorization: `Bearer ${await createServiceJwt()}` }),
});
```

browsers don't support `headers`.

### changing parameters

call `reconnect()` after changing what those functions return:

```ts
let wantedKinds = ['commit'];

const messages = subscribe(schema, {
	service,
	params: () => ({ cursor, kinds: wantedKinds }),
});

wantedKinds = ['commit', 'identity'];
messages.reconnect();
```

### slow consumers

up to `maxBufferedBytes` is buffered before the socket is paused. runtimes that can't pause, like
browsers and Node.js, disconnect and resume from the cursor instead. use `ws` to avoid this on
Node.js:

```ts
import { WebSocket } from 'ws';

const messages = subscribe(schema, { service, WebSocket });
```

### detecting dead connections

connections are replaced after 5 minutes without messages. lower `idleTimeout` for busy services:

```ts
const messages = subscribe(ComAtprotoSyncSubscribeRepos, {
	service: 'wss://bsky.network',
	idleTimeout: 30_000,
});
```

### stopping the subscription

break out of the loop, or call `close()` to end it from elsewhere:

```ts
process.once('SIGTERM', () => messages.close());
```

or pass an `AbortSignal` to reject iteration with its reason:

```ts
const messages = subscribe(schema, { service, signal: AbortSignal.timeout(10_000) });
```
