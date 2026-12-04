# @atcute/space

low-level primitives for AT Protocol spaces.

```sh
npm install @atcute/space
```

AT Protocol spaces store permissioned data in per-user repositories outside the public firehose.
unlike public repositories, space repositories use homomorphic set hashes (`LtHash`) instead of
Merkle Search Trees, serialize as DASL [STAR][dasl-star] archives, authenticate responses with
per-request HPKE + RFC 9421 MACs instead of public signatures, and authorize reads with key-bound
space credentials.

this package provides the runtime-agnostic codecs and cryptographic primitives shared by both
syncers/clients and space/repo hosts.

[dasl-star]: https://dasl.ing/star.html

## usage

### set hashes (`LtHash`)

each record in a space repository contributes `{collection}/{rkey}/{cid}` to a 2048-byte `LtHash`
state (1024 little-endian `u16` lanes derived with BLAKE3 XOF). addition and subtraction commute, so
incremental syncers can persist the 2048-byte state and apply ops from `listRepoOps` in any order:

```ts
import { LtHash } from '@atcute/space/lthash';

// start empty or resume from a persisted 2048-byte buffer
const hash = LtHash.fromState(savedState);

hash.applyOps([
	{ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad42b', cid: newCid, prev: null },
	{ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad42c', cid: null, prev: oldCid },
]);

// check against the commit's 32-byte SHA-256 `data` digest
if (!hash.matchesDigest(commit.data)) {
	// local state diverged — fall back to a full getRepo sync
}

// persist the updated 2048-byte state (returns a fresh copy)
const nextState = hash.state();
```

### space repository archives

`com.atproto.space.getRepo` streams a STAR archive with `$type: 'atproto-space-repo'`. the streaming
reader validates commit metadata up front, verifies strict key order and DAG-CBOR encoding as
records arrive, and checks the final `LtHash` digest against `commit.data` when the stream ends:

> [!IMPORTANT]
> `commit.data` can only be verified once the entire archive has been read. drain `records` to
> completion before treating yielded entries as verified.

```ts
import { readSpaceRepo } from '@atcute/space/repo';

await using reader = await readSpaceRepo(response.body!, {
	space: 'at:space/did:plc:.../com.example.group/general',
	repo: 'did:plc:...',
});

// reader.commit is parsed and checked against expected `space` / `repo` up front
console.log(reader.commit.rev);

const records = [];
for await (const entry of reader.records) {
	records.push(entry);
}

// retrieves the verified LtHash computed during streaming without re-hashing
const stateBytes = reader.lthash().state();
```

for runtimes without `await using`, wrap the reader in
`try { ... } finally { await reader.dispose(); }`.

if you want all records collected in one call, use `collectSpaceRepo` (accepts `Uint8Array`,
`ReadableStream<Uint8Array>`, `AsyncIterable<Uint8Array>`, or `Iterable<Uint8Array>`):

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

repo.commit; // verified SpaceRepoCommit
repo.lthash.state(); // 2048-byte LtHash state ready to persist
repo.records; // VerifiedSpaceRepoEntry[]
```

for streaming out large repositories without buffering the whole archive, use `writeSpaceRepoStream`
with pre-encoded records sorted in UTF-8 path order (produced by `serializeSpaceRecord`).

### space metadata archives

space authorities export host-side state (policy, opaque policy state, and writer set) as an
`atproto-space-meta` STAR archive for account migration:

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
console.log(parsed.writers);
```

### response MACs (HPKE + RFC 9421)

space repo commits and records are authenticated with per-request `hmac-sha256` HTTP message
signatures (RFC 9421) rather than public signatures, so a leaked response proves nothing to a third
party. the shared secret is derived via HPKE Export-only `DHKEM(P-256, HKDF-SHA256)` against the
repo author's `#atproto_kem` key.

#### syncer side

generate a fresh ephemeral key share per request, send it in `Accept-Signature`, and verify the
response headers:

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

for `com.atproto.space.getRecord`, use `RECORD_MAC_PROFILE` and `verifyRecord()`, which checks both
the `Atproto-Space-Record` MAC and that the returned record encodes to its claimed CID.

#### repo host side

parse `Accept-Signature`, decapsulate the shared secret using the account's `#atproto_kem` private
key, and attach the response MAC headers:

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

space credentials carry no `aud` claim; instead, each request binds the credential to the target
host DID with an RFC 9421 `ecdsa-p256-sha256` signature over `authorization` and
`atproto-space-audience`:

```ts
import { verifySpaceCredential } from '@atcute/space/credential';
import { createCredentialPopHeaders, formatSpaceCredentialAuth } from '@atcute/space/mac';

// client / syncer side
const { headers } = await createCredentialPopHeaders({
	authorization: formatSpaceCredentialAuth(credentialJwt),
	audience: targetHostDid,
	keypair: holderP256Keypair,
});

// host side: verify credential JWT, authority binding, audience, and PoP signature in one call
const verified = await verifySpaceCredential(request.headers, {
	audience: myServiceDid, // or `null` to check `verified.audience` yourself
	space: expectedSpace, // optional
	getSigningKey: (authority, forceRefresh) =>
		resolveAtprotoKey(authority, { noCache: forceRefresh }),
});
```

for low-level control over individual steps, use `parseSpaceCredentialAuth` and
`verifyCredentialPopHeaders` from `@atcute/space/mac` alongside `verifySpaceToken` from
`@atcute/space/token`.

### space tokens

`@atcute/space/token` handles the three compact JWS token types used in the sync handshake:

- `delegation` (`atproto-space-delegation+jwt`) — user PDS → space host
- `client_attestation` (`atproto-client-attestation+jwt`) — OAuth client → space host
- `credential` (`atproto-space-credential+jwt`) — space authority → syncer / repo hosts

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

// for external JWT signers like @atcute/oauth-keyset, build the unsigned header and payload:
const unsigned = buildClientAttestation({
	clientId: 'https://app.example.com/client-metadata.json',
	aud: spaceHostAud(spaceDid),
	kid: 'key-1',
});

// verification automatically retries once with `forceRefresh = true` if a signing key rotated
const verified = await verifySpaceToken('delegation', delegation, {
	aud: spaceHostAud(spaceDid),
	sub: spaceRef,
	maxAge: 300, // optional cap (in seconds) for bounding single-use jti replay caches
	async getSigningKey(iss, forceRefresh) {
		return resolveAtprotoDidKey(iss, { noCache: forceRefresh });
	},
});
```

### space checkpoints

`@atcute/space/checkpoint` tracks a syncer's position in a space's writer set.

```ts
import {
	advanceSpaceCheckpoint,
	observeSpaceAuthorization,
	observeSpaceUpdate,
	planSpaceCatchUp,
} from '@atcute/space/checkpoint';

// check a sequenced repoWrite / repoRemoved notification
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
		// obs.catchUp is { type: 'since', cursor } or { type: 'whole' } if older than 72h
		break;
	}
}

// check the spaceRev returned by authorizeSpaceSync
const auth = observeSpaceAuthorization(checkpoint, authorizedSpaceRev);
if (auth.type === 'up_to_date') {
	await saveCheckpoint(auth.next);
}

// plan a catch-up listing and advance once synced
const mode = planSpaceCatchUp(checkpoint);
const next = advanceSpaceCheckpoint(checkpoint, maxSpaceRev);
```
