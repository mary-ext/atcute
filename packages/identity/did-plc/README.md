# @atcute/did-plc

create, verify, and submit did:plc operations.

```sh
npm install @atcute/did-plc
```

this package provides tools for creating and updating did:plc identities, and for verifying the logs
that a directory like [plc.directory](https://web.plc.directory) keeps of them.

for only resolving a DID to its DID document, see `@atcute/identity-resolver`.

## usage

### updating an identity

```ts
import { PlcClient, replaceHandle, updateIdentity } from '@atcute/did-plc';

const client = new PlcClient();

const { cid, operation } = await updateIdentity(client, did, rotationKey, (state) => ({
	alsoKnownAs: replaceHandle(state.alsoKnownAs, 'alice.example.com'),
}));
```

fields that aren't returned are left as they are. the ones that are get replaced as a whole, so
spread the current value when adding to it. return `null` if there's nothing to change:

```ts
await updateIdentity(client, did, rotationKey, ({ verificationMethods }) => {
	if (verificationMethods.atproto_kem === kemDidKey) {
		return null;
	}

	return { verificationMethods: { ...verificationMethods, atproto_kem: kemDidKey } };
});
```

the current state is verified before anything gets signed. `PlcConflictError` is thrown if the
identity was changed by something else in the meantime, in which case it's safe to try again.

### creating an identity

```ts
import {
	assertValidOperation,
	buildGenesisOperation,
	deriveDid,
	signOperation,
} from '@atcute/did-plc';

const unsigned = buildGenesisOperation({
	rotationKeys: [recoveryDidKey, rotationDidKey], // highest priority first
	verificationMethods: { atproto: signingDidKey },
	alsoKnownAs: ['at://alice.example.com'],
	services: {
		atproto_pds: { type: 'AtprotoPersonalDataServer', endpoint: 'https://pds.example.com' },
	},
});

// throws if the directory wouldn't accept it
assertValidOperation(unsigned);

const operation = await signOperation(unsigned, rotationKey);

const did = deriveDid(operation);
// -> "did:plc:..."

await client.submitOperation(did, operation);
```

### signing separately

to have an update reviewed first, or signed somewhere else, go through the steps of
`updateIdentity()` yourself:

```ts
import {
	assertValidOperation,
	buildUpdateOperation,
	signOperation,
	verifyAuditLog,
	verifyOperation,
} from '@atcute/did-plc';

const { head } = await verifyAuditLog(did, await client.getAuditLog(did));

const base = head.operation;
if (base.type === 'plc_tombstone') {
	throw new Error(`identity is deactivated`);
}

const unsigned = buildUpdateOperation(base, () => ({ rotationKeys: newRotationKeys }));
assertValidOperation(unsigned, base);

const operation = await signOperation(unsigned, signer);
await verifyOperation(base, operation);

await client.submitOperation(did, operation);
```

`signer` is a private key from `@atcute/crypto`, or any object with a `sign()` method that returns a
raw 64-byte ECDSA signature with a low S value. hardware keys often return DER instead, which has to
be converted.

to deactivate an identity, use `buildTombstoneOperation()` in place of `buildUpdateOperation()`.

### listing changes

find out what an operation changes, like when asking someone to confirm it:

```ts
import { diffOperationData, extractOperationData } from '@atcute/did-plc';

const changes = diffOperationData(extractOperationData(base), unsigned);
// -> [{ field: 'alsoKnownAs', type: 'updated', prev: 'at://alice.test', next: 'at://bob.test' }]

const isHandleOnly = changes.every((change) => change.field === 'alsoKnownAs');
```

changes are either `added`, `removed`, `updated` or `reordered`, and the ones for verification
methods and services have the `id` of what changed.

to show the history of an identity, compare each operation with the one its `prev` refers to. that's
not always the one listed before it, as operations can be undone by a dispute.

### verifying an identity

> [!IMPORTANT]  
> `PlcClient` only checks the shape of a response. verify the audit log if you don't want to trust
> the directory. it can't make up operations, but it can still hide the latest ones.

```ts
import { formatDidDocument, verifyAuditLog } from '@atcute/did-plc';

const log = await verifyAuditLog(did, await client.getAuditLog(did));

log.canonical; // operations in effect
log.nullified; // operations undone by a dispute

// null if the identity is deactivated
if (log.data !== null) {
	const doc = formatDidDocument(log.data);
	// -> { '@context': [...], id: 'did:plc:...', service: [...], ... }
}
```

### verifying a single operation

check an operation made by someone else, like one that's submitted through your server:

```ts
import { defs, verifyOperation } from '@atcute/did-plc';
import * as v from 'valibot';

const operation = v.parse(defs.operation, input);
const latest = await client.getLastOperation(did);

const signedBy = await verifyOperation(latest, operation);
// -> "did:key:..."
```

### disputing an operation

a rotation key can undo operations signed by a lower-priority one for up to 72 hours. the dispute
follows the last operation to keep, and everything after it is undone:

```ts
import {
	buildUpdateOperation,
	getDisputeCandidates,
	signOperation,
	verifyAuditLog,
} from '@atcute/did-plc';

const { canonical, head } = await verifyAuditLog(did, await client.getAuditLog(did));

const candidate = getDisputeCandidates(canonical, recoveryDidKey).find(({ disputed }) => {
	return disputed.cid === unwantedCid;
});

if (candidate) {
	const unsigned = buildUpdateOperation(candidate.base.operation, () => ({
		rotationKeys: newRotationKeys,
	}));

	const operation = await signOperation(unsigned, recoveryKey);

	// `ifMatch` is the latest operation, which the dispute doesn't follow
	await client.submitOperation(did, operation, { ifMatch: head.cid });
}
```

### listing operations

go through the operations of every identity, in the order they were accepted:

```ts
let cursor = 0;

while (true) {
	const entries = await client.export({ after: cursor });

	const last = entries.at(-1);
	if (last === undefined) {
		break;
	}

	for (const { seq, did, operation } of entries) {
		console.log(seq, did, operation);
	}

	cursor = last.seq;
}
```

use `verifyNextEntry()` to add an entry to a log you've already verified.

### handling errors

```ts
import {
	InvalidResponseError,
	InvalidSignatureError,
	OperationConstraintError,
	PlcClientError,
	PlcConflictError,
	PlcError,
} from '@atcute/did-plc';

try {
	await updateIdentity(client, did, rotationKey, update);
} catch (err) {
	if (err instanceof PlcConflictError) {
		// identity was changed by something else, try again
	} else if (err instanceof PlcClientError) {
		// directory returned an error
		console.log(err.status, err.message, err.headers.get('retry-after'));
	} else if (err instanceof InvalidResponseError) {
		// directory returned something unexpected
		console.log(err.cause);
	} else if (err instanceof InvalidSignatureError) {
		// not signed by one of the rotation keys
	} else if (err instanceof OperationConstraintError) {
		// directory wouldn't accept the update
		console.log(err.code);
	} else if (err instanceof PlcError) {
		// catch-all, like for deactivated identities and invalid audit logs
	}
}
```

### client options

```ts
const client = new PlcClient({
	serviceUrl: 'https://plc.example.com',
	headers: { 'user-agent': 'my-app' },
	fetch: customFetch,
});

const log = await client.getAuditLog(did, { signal: AbortSignal.timeout(10_000) });
```
