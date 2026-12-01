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

## entrypoints

import from `@atcute/space` or from a granular subpath to keep bundles small:

| subpath                | contents                                                                      |
| ---------------------- | ----------------------------------------------------------------------------- |
| `@atcute/space`        | re-exports all modules and error classes                                      |
| `@atcute/space/lthash` | `LtHash`, `EMPTY_SPACE_REPO_HASH`, record path helpers                        |
| `@atcute/space/repo`   | `atproto-space-repo` STAR readers, streaming verifier, and writers            |
| `@atcute/space/meta`   | `atproto-space-meta` STAR readers and writers                                 |
| `@atcute/space/kem`    | WebCrypto HPKE `DHKEM(P-256, HKDF-SHA256)` Export-only key encapsulation      |
| `@atcute/space/mac`    | RFC 9421 commit/record response MACs and space credential proof-of-possession |
| `@atcute/space/token`  | delegation, client-attestation, and space-credential JWT codecs               |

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
import { readVerifiedSpaceRepoStream } from '@atcute/space/repo';

await using reader = await readVerifiedSpaceRepoStream(response.body!, {
	space: 'at:space/did:plc:.../com.example.group/general',
	repo: 'did:plc:...',
});

// reader.commit is parsed and checked against expected `space` / `repo` up front
console.log(reader.commit.rev);

const records = [];
let lthash;

while (true) {
	const next = await reader.records.next();
	if (next.done) {
		// the generator returns the verified LtHash so callers don't have to re-hash records
		lthash = next.value;
		break;
	}
	records.push(next.value);
}

const stateBytes = lthash.state();
```

for runtimes without `await using`, wrap the reader in
`try { ... } finally { await reader.dispose(); }`.

if you already have a full `Uint8Array` or want all records collected in one call, use
`readVerifiedSpaceRepo` (sync) or `collectVerifiedSpaceRepo` (accepts either `Uint8Array` or
`ReadableStream<Uint8Array>`):

```ts
import { collectVerifiedSpaceRepo, writeSpaceRepoArchive } from '@atcute/space/repo';

const { commit, state, archive } = await writeSpaceRepoArchive({
	space: 'at:space/did:plc:.../com.example.group/general',
	repo: 'did:plc:...',
	rev: '3kbcq3p7ad42b',
	records: [{ collection: 'app.bsky.feed.post', rkey: '3kbcq3p7ad42b', value: { text: 'hello' } }],
});

const result = await collectVerifiedSpaceRepo(archive, {
	space: commit.space,
	repo: commit.repo,
});

if (result.ok) {
	result.value.commit; // verified SpaceRepoCommit
	result.value.state; // 2048-byte LtHash state ready to persist
	result.value.records; // VerifiedSpaceRepoEntry[]
}
```

for streaming out large repositories without buffering the whole archive, use `writeSpaceRepoStream`
with pre-encoded records sorted in UTF-8 path order (produced by `serializeSpaceRecord`).

### space metadata archives

space authorities export host-side state (policy, opaque policy state, and writer set) as an
`atproto-space-meta` STAR archive for account migration:

```ts
import { readSpaceMetaArchive, writeSpaceMetaArchive } from '@atcute/space/meta';

const bytes = await writeSpaceMetaArchive({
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

const parsed = readSpaceMetaArchive(bytes);
if (parsed.ok) {
	console.log(parsed.value.writers);
}
```

streaming variants `readSpaceMetaStream` and `writeSpaceMetaStream` are also exported.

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
import { encapsulateSpaceMacKey, p256DidKeyFromVerificationMaterial } from '@atcute/space/kem';
import {
	COMMIT_MAC_PROFILE,
	MAC_REQUEST_HEADER,
	formatAcceptSignatureHeader,
	verifyCommit,
} from '@atcute/space/mac';

const kemMaterial = getAtprotoKemVerificationMaterial(authorDidDoc);
const kemKey = p256DidKeyFromVerificationMaterial(kemMaterial!);
if (!kemKey.ok) {
	throw kemKey.error;
}

const { keyShare, secret } = await encapsulateSpaceMacKey(kemKey.value);

const response = await fetch(url, {
	headers: {
		[MAC_REQUEST_HEADER]: formatAcceptSignatureHeader(COMMIT_MAC_PROFILE, keyShare),
	},
});

const verified = await verifyCommit(commit, {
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
import { decapsulateSpaceMacKey } from '@atcute/space/kem';
import {
	COMMIT_MAC_PROFILE,
	createCommitMacHeaders,
	macExposedHeaders,
	parseAcceptSignatureHeader,
} from '@atcute/space/mac';

const req = parseAcceptSignatureHeader(request.headers.get('accept-signature'), COMMIT_MAC_PROFILE);
if (!req.ok) {
	// invalid Accept-Signature header
}

if (req.ok && req.value) {
	const shared = await decapsulateSpaceMacKey(
		authorKemPrivateKey,
		req.value.keyShare,
		authorKemDidKey,
	);
	if (shared.ok) {
		const { headers } = await createCommitMacHeaders(commit, {
			...req.value,
			secret: shared.value,
		});
		// for CORS responses, also expose macExposedHeaders(COMMIT_MAC_PROFILE)
	}
}
```

### space credential proof-of-possession

space credentials carry no `aud` claim; instead, each request binds the credential to the target
host DID with an RFC 9421 `ecdsa-p256-sha256` signature over `authorization` and
`atproto-space-audience`:

```ts
import {
	createCredentialPopHeaders,
	formatSpaceCredentialAuth,
	parseSpaceCredentialAuth,
	verifyCredentialPopHeaders,
} from '@atcute/space/mac';

// client / syncer side
const { headers } = await createCredentialPopHeaders({
	authorization: formatSpaceCredentialAuth(credentialJwt),
	audience: targetHostDid,
	keypair: holderP256Keypair,
});

// host side
const rawJwt = parseSpaceCredentialAuth(request.headers.get('authorization'));
// verify `rawJwt` with `verifySpaceToken('credential', ...)` to get `payload.cnf.kid`, then:
const pop = await verifyCredentialPopHeaders(request.headers, payload.cnf.kid);
```

### space tokens

`@atcute/space/token` handles the three compact JWS token types used in the sync handshake:

- `delegation` (`atproto-space-delegation+jwt`) — user PDS → space host
- `clientAttestation` (`atproto-client-attestation+jwt`) — OAuth client → space host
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
	maxAgeSec: 300, // optional cap for bounding single-use jti replay caches
	async getSigningKey(iss, forceRefresh) {
		return resolveAtprotoDidKey(iss, { noCache: forceRefresh });
	},
});
```
