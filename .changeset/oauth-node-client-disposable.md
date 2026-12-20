---
'@atcute/oauth-node-client': minor
---

implement `Disposable` (`dispose()` / `[Symbol.dispose]()`) on `OAuthClient`

cleans up background timers on internal caches created when custom stores aren't provided.

```ts
using oauth = new OAuthClient({
	// ...
});
```
