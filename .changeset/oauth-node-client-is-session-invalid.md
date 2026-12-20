---
'@atcute/oauth-node-client': minor
---

add `isSessionInvalidError()` to distinguish permanent session failures from transient errors

also treats `400 invalid_client` during refresh as a terminal `TokenRefreshError`.

```ts
import { isSessionInvalidError } from '@atcute/oauth-node-client';

try {
	const session = await oauth.restore(sessionId);
} catch (err) {
	if (isSessionInvalidError(err)) {
		clearSessionCookie();
	}
}
```
