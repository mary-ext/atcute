---
'@atcute/did-plc': minor
---

add `updateIdentity()` for changing an existing identity

it verifies the current state, then signs and submits an operation with your changes. fields that
aren't returned are left as they are.

```ts
import { replaceHandle, updateIdentity } from '@atcute/did-plc';

await updateIdentity(client, did, rotationKey, (state) => ({
	alsoKnownAs: replaceHandle(state.alsoKnownAs, 'alice.example.com'),
}));
```
