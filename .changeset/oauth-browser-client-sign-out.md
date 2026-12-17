---
'@atcute/oauth-browser-client': minor
---

add top-level `signOut()` helper to revoke and delete a session by DID

```ts
import { signOut } from '@atcute/oauth-browser-client';

await signOut(did);
```
