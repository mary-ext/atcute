---
'@atcute/oauth-node-client': minor
---

accept `signal` across `restore()`, `callback()`, `revoke()`, `OAuthSession#getTokenInfo()`, and
`OAuthSession#signOut()`

caller signals are combined with the internal refresh timeout, and `restore()` also forwards
`allowStale` to authorization server metadata resolution when `refresh` is `false`.

```ts
const session = await oauth.restore(sessionId, {
	signal: AbortSignal.timeout(5_000),
});
```
