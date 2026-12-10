# @atcute/space

low-level primitives for AT Protocol spaces.

```sh
npm install @atcute/space
```

this package provides `LtHash` set hashes, space repository and metadata [STAR][dasl-star] codecs,
HPKE + RFC 9421 response MACs, space tokens and credential verification, and sync checkpoint helpers
for both clients and hosts.

[dasl-star]: https://dasl.ing/star.html

## usage

### set hashes (`LtHash`)

persist the 2048-byte `LtHash` state, apply ops incrementally, and check the digest against a
commit:

```ts
import { LtHash } from '@atcute/space/lthash';

const hash = LtHash.fromState(savedState);

hash.applyOps([
	{ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad42b', cid: newCid, prev: null },
	{ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad42c', cid: null, prev: oldCid },
]);

if (!hash.matchesDigest(commit.data)) {
	// local state diverged — fall back to a full getRepo sync
}

const nextState = hash.state();
```

### space repository archives

stream `atproto-space-repo` STAR archives with `readSpaceRepo`:

> [!IMPORTANT]  
> `commit.data` is checked only when the stream ends. drain `records` to completion before trusting
> yielded entries.

```ts
import { readSpaceRepo } from '@atcute/space/repo';

await using reader = await readSpaceRepo(response.body!, {
	space: 'at:space/did:plc:.../com.example.group/general',
	repo: 'did:plc:...',
});

console.log(reader.commit.rev);

const records = [];
for await (const entry of reader.records) {
	records.push(entry);
}

const stateBytes = reader.lthash().state();
```

for runtimes without `await using`, wrap the reader in
`try { ... } finally { await reader.dispose(); }`.

to collect all records in one call, or build an archive buffer from records, use `collectSpaceRepo`
and `writeSpaceRepoArchive`:

```ts
import { collectSpaceRepo, writeSpaceRepoArchive } from '@atcute/space/repo';

const { commit, state, archive } = await writeSpaceRepoArchive({
	space: 'at:space/did:plc:.../com.example.group/general',
	repo: 'did:plc:...',
	rev: '3kbcq3p7ad42b',
	records: [{ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad42b', value: { text: 'hello' } }],
});

const repo = await collectSpaceRepo(archive, {
	space: commit.space,
	repo: commit.repo,
});
```

for streaming out large repositories without buffering, use `writeSpaceRepoStream` with pre-encoded
records sorted in UTF-8 path order (via `serializeSpaceRecord`).

### space metadata archives

read and write `atproto-space-meta` STAR archives:

```ts
import { readSpaceMeta, writeSpaceMeta } from '@atcute/space/meta';

const bytes = await writeSpaceMeta({
	space: 'at:space/did:plc:.../com.example.group/general',
	policy: { $type: 'com.atproto.memberspace.defs#policy' },
	policyState: [
		{ key: 'com.atproto.memberspace.member/did:plc:...', value: { read: true, write: true } },
	],
	writers: [
		{
			did: 'did:plc:...',
			repoRev: '3kbcq3p7ad42b',
			data: commitData,
			spaceRev: '3kbcq3p7ad42c',
		},
	],
});

const parsed = await readSpaceMeta(bytes);
```

### response MACs (HPKE + RFC 9421)

#### syncer side

encapsulate against the author's `#atproto_kem` key, send `Accept-Signature`, and verify the
response:

```ts
import { getAtprotoKemVerificationMaterial } from '@atcute/identity';
import { encapsulate, p256DidKeyFromVerificationMaterial } from '@atcute/space/kem';
import {
	COMMIT_MAC_PROFILE,
	MAC_REQUEST_HEADER,
	formatMacRequest,
	verifyCommit,
} from '@atcute/space/mac';

const kemMaterial = getAtprotoKemVerificationMaterial(authorDidDoc);
const kemKey = p256DidKeyFromVerificationMaterial(kemMaterial!);

const { keyShare, secret } = await encapsulate(kemKey);

const response = await fetch(url, {
	headers: {
		[MAC_REQUEST_HEADER]: formatMacRequest(COMMIT_MAC_PROFILE, keyShare),
	},
});

await verifyCommit(commit, {
	space,
	repo,
	headers: response.headers,
	keyShare,
	secret,
});
```

for `com.atproto.space.getRecord`, use `RECORD_MAC_PROFILE` and `verifyRecord()`.

#### repo host side

parse `Accept-Signature`, decapsulate with the `#atproto_kem` private key, and attach the response
headers:

```ts
import { decapsulate } from '@atcute/space/kem';
import {
	COMMIT_MAC_PROFILE,
	createCommitMacHeaders,
	macExposedHeaders,
	parseMacRequest,
} from '@atcute/space/mac';

const req = parseMacRequest(request.headers.get('accept-signature'), COMMIT_MAC_PROFILE);
if (req) {
	const secret = await decapsulate(authorKemPrivateKey, req.keyShare, authorKemDidKey);
	const { headers } = await createCommitMacHeaders(commit, { ...req, secret });
	// for CORS responses, also expose macExposedHeaders(COMMIT_MAC_PROFILE)
}
```

### space credential proof-of-possession

sign outgoing requests with `createCredentialPopHeaders` and verify incoming requests with
`verifySpaceCredential`:

```ts
import { verifySpaceCredential } from '@atcute/space/credential';
import { createCredentialPopHeaders, formatSpaceCredentialAuth } from '@atcute/space/mac';

// client / syncer side
const { headers } = await createCredentialPopHeaders({
	authorization: formatSpaceCredentialAuth(credentialJwt),
	audience: targetHostDid,
	keypair: holderP256Keypair,
});

// host side
const verified = await verifySpaceCredential(request.headers, {
	audience: myServiceDid, // or `null` to check `verified.audience` yourself
	space: expectedSpace,
	getSigningKey: (authority, forceRefresh) =>
		resolveAtprotoKey(authority, { noCache: forceRefresh }),
});
```

for lower-level control over individual steps, use `parseSpaceCredentialAuth` and
`verifyCredentialPopHeaders` from `@atcute/space/mac` alongside `verifySpaceToken` from
`@atcute/space/token`.

### space tokens

`@atcute/space/token` creates, parses, and verifies `'delegation'`, `'client_attestation'`, and
`'credential'` JWTs:

```ts
import {
	buildClientAttestation,
	createDelegationToken,
	createSpaceCredential,
	spaceHostAud,
	verifySpaceToken,
} from '@atcute/space/token';

const delegation = await createDelegationToken({
	iss: userDid,
	sub: spaceRef,
	aud: spaceHostAud(spaceDid),
	keypair: userSigningKeypair,
});

const credential = await createSpaceCredential({
	iss: spaceDid,
	sub: spaceRef,
	keyId: holderP256DidKey,
	keypair: authoritySigningKeypair,
});

// for external JWT signers like @atcute/oauth-keyset
const unsigned = buildClientAttestation({
	clientId: 'https://app.example.com/client-metadata.json',
	aud: spaceHostAud(spaceDid),
	kid: 'key-1',
});

const verified = await verifySpaceToken('delegation', delegation, {
	aud: spaceHostAud(spaceDid),
	sub: spaceRef,
	maxAge: 300,
	async getSigningKey(iss, forceRefresh) {
		return resolveAtprotoDidKey(iss, { noCache: forceRefresh });
	},
});
```

### space checkpoints

`@atcute/space/checkpoint` tracks a syncer's position in a space's writer set:

```ts
import {
	advanceSpaceCheckpoint,
	observeSpaceAuthorization,
	observeSpaceUpdate,
	planSpaceCatchUp,
} from '@atcute/space/checkpoint';

const obs = observeSpaceUpdate(checkpoint, { spaceRev, prevSpaceRev });
switch (obs.type) {
	case 'stale': {
		break;
	}
	case 'in_sequence': {
		await applyRepoUpdate();
		await saveCheckpoint(obs.next);
		break;
	}
	case 'gap': {
		// obs.catchUp is { type: 'since', cursor } or { type: 'whole' }
		break;
	}
}

const auth = observeSpaceAuthorization(checkpoint, authorizedSpaceRev);
if (auth.type === 'up_to_date') {
	await saveCheckpoint(auth.next);
}

const mode = planSpaceCatchUp(checkpoint);
const next = advanceSpaceCheckpoint(checkpoint, maxSpaceRev);
```
