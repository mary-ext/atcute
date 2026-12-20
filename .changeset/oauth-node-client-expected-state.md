---
'@atcute/oauth-node-client': minor
---

add `expectedState` option to `callback()` for login CSRF verification

validated with a constant-time comparison before reading or consuming state from `stateStore`.

```ts
const { session, state } = await oauth.callback(params, {
	expectedState: stateCookie ?? '',
});
```
