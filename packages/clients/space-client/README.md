# @atcute/space-client

credential resolver and verified cross-PDS reader for AT Protocol spaces.

```sh
npm install @atcute/space-client
```

this package handles the cross-PDS protocol layer required to read and sync other members'
repositories in a space:

- exchanging delegation tokens and optional OAuth client attestations at the space authority's PDS
  (`com.atproto.space.authorizeSpaceSync`)
- signing every outbound request with `Atproto-Space-Credential` RFC 9421 proof-of-possession
- negotiating per-request HPKE `#atproto_kem` response MACs (`Accept-Signature`) and retrying once
  when a writer rotates their `#atproto_kem` key or a credential is revoked
- streaming `atproto-space-repo` STAR archives and blobs with `LtHash`, CID, and byte-limit checks

## usage

### setting up a credential resolver

construct one `XrpcSpaceCredentialResolver` per principal/session with a `DidDocumentResolver` (from
`@atcute/identity-resolver`) and a delegation token source. credentials are cached in memory per
space, deduplicated while in flight, and proactively renewed before expiry:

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

const didResolver = new CompositeDidDocumentResolver({
	methods: {
		plc: new PlcDidDocumentResolver(),
		web: new WebDidDocumentResolver(),
	},
});

const credentialResolver = new XrpcSpaceCredentialResolver({
	didResolver,
	// omit for anonymous reads of public-read spaces
	delegationTokenProvider: delegationTokenProviderFromClient(userPdsClient),
});
```

never share a resolver across different users: a credential carries the principal's access. build a
new resolver on session switch, and call `credentialResolver.evict(space)` when a deletion or
revocation notice arrives.

for service-account self-delegation, use `delegationTokenProviderFromKeypair`. if clients push
delegation tokens to your backend out-of-band, pass a `delegationTokenProvider` that drains a
pending-token map. for spaces restricted to specific OAuth clients, pass `clientAttestationProvider`
using `clientAttestationProviderFromKeypair` or `clientAttestationProviderFromSigner` (for external
JWT signers such as `@atcute/oauth-crypto` + `@atcute/oauth-keyset`). for multi-candidate syncers or
custom caching strategies, implement `SpaceCredentialResolver` directly using `authorizeSpaceSync`.

note that PDSes reject `space:` OAuth scopes whose space-type lexicon cannot be resolved via
`_lexicon` DNS, so publish your space-type lexicon before requesting OAuth access.

### reading records and blobs

`SpaceReader` takes a plain `SpaceRef` string (`at:space/{authority}/{spaceType}/{skey}`):

```ts
import { SpaceReader } from '@atcute/space-client/reader';

const reader = new SpaceReader({
	space: 'at:space/did:plc:.../com.example.forum/general',
	credentialResolver,
	didResolver,
});

// list active and removed writers
const {
	complete,
	writers,
	removed,
	checkpoint: nextCheckpoint,
} = await reader.writers({
	checkpoint,
});

// list records from a writer's repo
const { records } = await reader.listRecords(writers[0]!.repo, {
	collection: 'com.example.forum.post',
});

// fetch a single MAC + CID verified record (`null` on RecordNotFound)
const post = await reader.getRecord(writers[0]!.repo, 'com.example.forum.post', '3kbcq3p7ad42b');

// fetch a blob with a byte cap
const blob = await reader.getBlob(writers[0]!.repo, cid, {
	maxBytes: 10 * 1024 * 1024,
});
```

for large or unverified blobs, use `reader.getBlobStream(repo, cid)` to stream directly without
buffering.

### syncing a writer's repository

`pullRepo()` tries an incremental `listRepoOps` sync against a provided checkpoint and automatically
falls back to a full `getRepo()` snapshot if there is no checkpoint, the oplog diverged or failed
verification, or an optional `lookup` guard detects local drift:

```ts
const result = await reader.pullRepo(writerDid, { checkpoint });
switch (result.type) {
	case 'unchanged': {
		break;
	}
	case 'changes': {
		for (const change of result.changes) {
			switch (change.type) {
				case 'put': {
					await db.putRecord(writerDid, change.collection, change.rkey, change.cid, change.value);
					break;
				}
				case 'delete': {
					await db.deleteRecord(writerDid, change.collection, change.rkey);
					break;
				}
			}
		}
		await db.saveCheckpoint(writerDid, { rev: result.commit.rev, state: result.state });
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

for large repositories where you want to process records without buffering them all in memory, use
`reader.getRepoStream(writerDid)` (which verifies the commit MAC up front and exposes
`reader.lthash()` once `records` finishes iterating).

### syncing a whole space

`reader.pass()` walks the writer set from a `SpaceCheckpoint` and pulls changed writers with bounded
concurrency, yielding per-writer outcomes instead of aborting on the first bad writer. call
`pass.result()` once iteration finishes for the updated checkpoint (or a space-level `deleted` /
`denied` / `suspended` state):

```ts
const pass = reader.pass({
	checkpoint,
	head: (repo) => db.getRepoHead(repo),
	concurrency: 4,
});

for await (const outcome of pass) {
	switch (outcome.type) {
		case 'pulled': {
			await applyPullResult(outcome.repo, outcome.result);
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
			// transient failure: checkpoint stops before this writer so the next pass retries it
			log.warn('writer pull failed', outcome.repo, outcome.error);
			break;
		}
	}
}

const end = pass.result();
switch (end.type) {
	case 'completed': {
		if (end.complete) {
			await db.pruneReposNotIn(end.writers);
		}
		await db.saveSpaceCheckpoint(end.checkpoint);
		break;
	}
	case 'deleted': {
		await db.deleteSpace(reader.space);
		break;
	}
	case 'denied':
	case 'suspended': {
		break;
	}
}
```

calling `reader.pass()` without `head` pulls every active writer as a snapshot.

### receiving space update notifications

if you register a `notifyRegistrationProvider` on your credential resolver, use
`SpaceNotifyVerifier` in your webhook routes to validate inbound `confirmRegistration` and
`notifySpaceUpdate` payloads and compare the body `token` in constant time.

notify registrations lapse with their credential (typically 10 minutes), so renew them periodically
by calling `credentialResolver.resolve(space)` on a timer — or call `reader.status()` to probe space
status and check `status.credential.spaceRev` with `observeSpaceAuthorization()` if a
`registration_expired` or `space_deleted` update arrives:

```ts
import { observeSpaceAuthorization, observeSpaceUpdate } from '@atcute/space/checkpoint';
import { SpaceNotifyVerifier } from '@atcute/space-client/notify';

const verifier = new SpaceNotifyVerifier({
	getToken: (space) => db.getNotifyToken(space),
});

app.post('/xrpc/com.atproto.space.confirmRegistration', async (c) => {
	const confirmed = await verifier.confirmRegistration(body);
	if (!confirmed.ok) {
		return c.json({ error: 'InvalidRequest' }, confirmed.reason === 'invalid_input' ? 400 : 401);
	}

	return c.json({ challenge: confirmed.value.challenge });
});

app.post('/xrpc/com.atproto.space.notifySpaceUpdate', async (c) => {
	const verified = await verifier.verifyUpdate(body);
	if (!verified.ok) {
		return c.json({ error: 'InvalidRequest' }, verified.reason === 'invalid_input' ? 400 : 401);
	}

	const event = verified.value;
	const checkpoint = await db.getSpaceCheckpoint(event.space);

	switch (event.type) {
		case 'repo_write':
		case 'repo_removed': {
			const obs = observeSpaceUpdate(checkpoint, event);
			switch (obs.type) {
				case 'stale': {
					break;
				}
				case 'in_sequence': {
					if (event.type === 'repo_write') {
						// event.data is already decoded to Uint8Array
						await syncRepo(event.space, event.repo);
					} else {
						await removeRepo(event.space, event.repo);
					}
					await db.saveSpaceCheckpoint(event.space, obs.next);
					break;
				}
				case 'gap': {
					await catchUpSpace(event.space, checkpoint);
					break;
				}
			}
			break;
		}
		case 'registration_expired': {
			const status = await reader.status();
			if (status.type === 'deleted') {
				await db.deleteSpace(event.space);
			} else if (status.type === 'available') {
				const check = observeSpaceAuthorization(checkpoint, status.credential.spaceRev);
				if (check.type === 'behind') {
					await catchUpSpace(event.space, checkpoint);
				} else if (check.type === 'up_to_date') {
					await db.saveSpaceCheckpoint(event.space, check.next);
				}
			}
			break;
		}
		case 'space_deleted': {
			const status = await reader.status();
			if (status.type === 'deleted') {
				await db.deleteSpace(event.space);
			}
			break;
		}
	}
});
```

### presenting and verifying space credentials toward your own service

apps can also accept a member's space credential directly (for example, to gate an appview search or
live endpoint) by addressing the RFC 9421 proof-of-possession signature to the service's own DID.

client side:

```ts
import { credentialHeaders } from '@atcute/space-client/credentials';

const cred = await credentialResolver.resolve(space);
const headers = await credentialHeaders(cred, 'did:web:api.example.com');

const res = await fetch(
	`https://api.example.com/xrpc/com.example.search?space=${encodeURIComponent(space)}`,
	{
		headers,
	},
);
```

service side:

```ts
import { SpaceCredentialVerifier } from '@atcute/space-client/verifier';

const credentialVerifier = new SpaceCredentialVerifier({
	didResolver,
	// pass `null` when audience varies per request (e.g. a repo host) and pass `audience` per call
	audience: 'did:web:api.example.com',
});

app.get('/xrpc/com.example.search', async (c) => {
	const auth = await credentialVerifier.verify(c.req.raw.headers, {
		space: requestedSpace,
		signal: c.req.raw.signal,
	});
	if (!auth.ok) {
		return c.json(
			{ error: auth.error, message: auth.message },
			auth.error === 'InvalidCredential' ? 400 : 401,
		);
	}

	// auth.value: { space, authority, audience, jti, keyId, issuedAt, expiresAt }
});
```

repo hosts honoring `com.atproto.space.notifyCredentialsRevoked` should check revocation for
`(auth.value.space, auth.value.jti)` after verification succeeds. when verifying credentials without
an expected `space`, unverified tokens can still name arbitrary `did:web` authorities, so configure
`didResolver`'s `fetch` to reject non-public addresses (see
[server-side resolution and SSRF](../../identity/identity-resolver/README.md#server-side-resolution-and-ssrf)).
