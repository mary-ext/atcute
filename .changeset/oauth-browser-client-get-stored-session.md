---
'@atcute/oauth-browser-client': major
---

split synchronous session reads out of `getSession()` into `getStoredSession()`

```ts
// before
const session = await getSession(did, { allowStale: true });
const agent = new OAuthUserAgent(session);

// after
const session = getStoredSession(did);
if (session) {
	const agent = new OAuthUserAgent(session);
}
```

the `allowStale` and `noCache` options have been dropped
