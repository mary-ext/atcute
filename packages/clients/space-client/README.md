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
const { writers, removed, spaceRev } = await reader.writers({ since });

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

### receiving space update notifications

if you register a `notifyRegistrationProvider` on your credential resolver, use
`SpaceNotifyVerifier` in your webhook routes to validate inbound `confirmRegistration` and
`notifySpaceUpdate` payloads and compare the body `token` in constant time.

notify registrations lapse with their credential (typically 10 minutes), so renew them periodically
by calling `credentialResolver.resolve(space)` on a timer — or re-authorize and catch up with
`reader.writers({ since })` if a `registrationExpired` update arrives:

```ts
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

	switch (verified.value.type) {
		case 'repoWrite': {
			// verified.value.data is already decoded to Uint8Array
			await syncRepo(verified.value.space, verified.value.repo);
			break;
		}
		case 'repoRemoved': {
			await removeRepo(verified.value.space, verified.value.repo);
			break;
		}
		case 'registrationExpired': {
			await reauthorizeSpace(verified.value.space);
			break;
		}
		case 'spaceDeleted': {
			await deleteSpace(verified.value.space);
			break;
		}
	}
});
```
