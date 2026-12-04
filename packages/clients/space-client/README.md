# @atcute/space-client

cross-PDS reader, syncer, and credential utilities for AT Protocol spaces.

```sh
npm install @atcute/space-client
```

this package handles reading and syncing other accounts' repositories in a space across PDSes,
validating inbound space update webhooks, and verifying space credentials on your own service.

for reading or writing the signed-in user's own space repository (or managing spaces you own), use
`@atcute/client` directly against their PDS instead.

## usage

### creating a reader

create a credential resolver for the acting principal, then construct a `SpaceReader` for the space
you want to read:

```ts
import {
	CompositeDidDocumentResolver,
	PlcDidDocumentResolver,
	WebDidDocumentResolver,
} from '@atcute/identity-resolver';
import {
	XrpcSpaceCredentialResolver,
	delegationTokenProviderFromClient,
} from '@atcute/space-client/credentials';
import { SpaceReader } from '@atcute/space-client/reader';

const didResolver = new CompositeDidDocumentResolver({
	methods: {
		plc: new PlcDidDocumentResolver(),
		web: new WebDidDocumentResolver(),
	},
});

const credentialResolver = new XrpcSpaceCredentialResolver({
	didResolver,
	// omit for anonymous reads of public-read spaces
	delegationTokenProvider: delegationTokenProviderFromClient(pdsClient),
});

const reader = new SpaceReader({
	space: 'at:space/did:plc:.../com.example.forum/general',
	credentialResolver,
	didResolver,
});
```

share one `credentialResolver` across spaces for the same principal (never across different users).
on a server, pass a `fetch` that blocks private and loopback addresses since PDS endpoints are
resolved from DID documents.

### syncing a space

`sync()` walks the writer set from a checkpoint and syncs changed repos concurrently:

```ts
const run = reader.sync({
	checkpoint,
	head: (repo) => db.getRepoHead(repo),
	concurrency: 4,
});

for await (const outcome of run) {
	switch (outcome.type) {
		case 'synced': {
			await applySyncResult(outcome.repo, outcome.result);
			break;
		}
		case 'removed': {
			await db.dropRepo(outcome.repo);
			break;
		}
		case 'unavailable': {
			await db.markRepoUnavailable(outcome.repo, outcome.reason);
			break;
		}
		case 'failed': {
			log.warn('writer sync failed', outcome.repo, outcome.error);
			break;
		}
	}
}

const end = run.result();
if (end.type === 'completed') {
	if (end.complete) {
		await db.pruneReposNotIn(end.writers);
	}
	await db.saveSpaceCheckpoint(end.checkpoint);
} else if (end.type === 'deleted') {
	await db.deleteSpace(reader.space);
}
```

omit `head` to fetch every active writer as a snapshot.

### syncing a single repo

`syncRepo()` syncs one writer's repo incrementally from a saved head, falling back to a full
snapshot when needed:

```ts
const result = await reader.syncRepo(writerDid, { head });

switch (result.type) {
	case 'unchanged': {
		break;
	}
	case 'changes': {
		await db.applyChanges(writerDid, result.changes);
		await db.saveRepoHead(writerDid, { rev: result.commit.rev, state: result.state });
		break;
	}
	case 'snapshot': {
		await db.replaceRepo(writerDid, result.records, {
			rev: result.commit.rev,
			state: result.state,
		});
		break;
	}
	case 'empty': {
		await db.clearRepo(writerDid);
		break;
	}
}
```

for large repositories, use `streamRepo(writerDid)` to process records without buffering them in
memory.

### reading records and blobs

fetch individual records, record listings, or blobs directly from a writer's repository:

```ts
// verified record (`null` on RecordNotFound)
const post = await reader.getRecord(writerDid, 'com.example.forum.post', '3kbcq3p7ad42b');

// single unverified page of records
const { records, cursor } = await reader.listRecords(writerDid, {
	collection: 'com.example.forum.post',
});

// CID-verified blob with a byte cap (`null` on BlobNotFound)
const blob = await reader.getBlob(writerDid, cid, { maxBytes: 10 * 1024 * 1024 });
```

`listRecords()`, `listBlobs()`, and `streamBlob()` are not verified; use `streamBlob()` when you
need to stream large blobs without buffering.

### update notifications

pass `notifyRegistrationProvider` to `XrpcSpaceCredentialResolver` and validate incoming webhooks
with `SpaceNotifyVerifier`. for stateless per-space tokens (no token table), share a
`createHmacNotifyTokenProvider` across both:

```ts
import { observeSpaceAuthorization, observeSpaceUpdate } from '@atcute/space/checkpoint';
import {
	SpaceCredentialKeepalive,
	XrpcSpaceCredentialResolver,
} from '@atcute/space-client/credentials';
import { SpaceNotifyVerifier, createHmacNotifyTokenProvider } from '@atcute/space-client/notify';

const getToken = createHmacNotifyTokenProvider(process.env.NOTIFY_SECRET!);

const credentialResolver = new XrpcSpaceCredentialResolver({
	didResolver,
	delegationTokenProvider,
	notifyRegistrationProvider: async (space) => ({
		endpoint: 'https://syncer.example',
		token: await getToken(space),
	}),
});

const verifier = new SpaceNotifyVerifier({ getToken });

app.post('/xrpc/com.atproto.space.confirmRegistration', async (c) => {
	const confirmed = await verifier.confirmRegistration(await c.req.json());
	if (!confirmed.ok) {
		return c.json({ error: 'InvalidRequest' }, confirmed.reason === 'invalid_input' ? 400 : 401);
	}

	return c.json({ challenge: confirmed.value.challenge });
});

app.post('/xrpc/com.atproto.space.notifySpaceUpdate', async (c) => {
	const verified = await verifier.verifyUpdate(await c.req.json());
	if (!verified.ok) {
		return c.json({ error: 'InvalidRequest' }, verified.reason === 'invalid_input' ? 400 : 401);
	}

	const event = verified.value;
	const checkpoint = await db.getSpaceCheckpoint(event.space);

	switch (event.type) {
		case 'repo_write':
		case 'repo_removed': {
			const obs = observeSpaceUpdate(checkpoint, event);
			if (obs.type === 'in_sequence') {
				// sync or drop event.repo, then persist obs.next
			} else if (obs.type === 'gap') {
				// trigger a reader.sync({ checkpoint }) catch-up
			}
			break;
		}
		case 'registration_expired':
		case 'space_deleted': {
			const status = await reader.checkStatus();
			if (status.type === 'deleted') {
				await db.deleteSpace(event.space);
			} else if (status.type === 'available') {
				const check = observeSpaceAuthorization(checkpoint, status.credential.spaceRev);
				if (check.type === 'behind') {
					// trigger a reader.sync({ checkpoint }) catch-up
				} else if (check.type === 'up_to_date') {
					await db.saveSpaceCheckpoint(event.space, check.next);
				}
			}
			break;
		}
	}

	return c.body(null, 200);
});
```

registrations expire with their credential (~10 minutes). you can rely on `registration_expired`
notices to wake idle spaces, or keep active spaces renewed ahead of `credential.renewAt` with
`SpaceCredentialKeepalive`:

```ts
const keepalive = new SpaceCredentialKeepalive({
	credentialResolver,
	spaces: activeSpaces,
	onRenew(space, credential) {
		// optionally pass credential.spaceRev to observeSpaceAuthorization()
	},
	onError(space, error) {
		// SpaceDeletedError and SpaceAccessDeniedError stop tracking automatically
	},
});
```

### verifying credentials on your own service

present space credentials to your own endpoints with `credentialHeaders()` and verify them with
`SpaceCredentialVerifier`:

```ts
// client side
import { credentialHeaders } from '@atcute/space-client/credentials';

const cred = await credentialResolver.resolve(space);
const headers = await credentialHeaders(cred, 'did:web:api.example.com');
const res = await fetch(url, { headers });
```

```ts
// service side
import { SpaceCredentialVerifier } from '@atcute/space-client/verifier';

const verifier = new SpaceCredentialVerifier({
	didResolver,
	audience: 'did:web:api.example.com',
});

const auth = await verifier.verify(request.headers, { space: requestedSpace });
if (!auth.ok) {
	return c.json(
		{ error: auth.error, message: auth.message },
		auth.error === 'InvalidCredential' ? 400 : 401,
	);
}
```
