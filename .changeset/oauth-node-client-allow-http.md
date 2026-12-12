---
'@atcute/oauth-node-client': minor
---

add `allowHttp` option to `OAuthClient` for developing against `http://` loopback servers

```ts
const oauth = new OAuthClient({
	// ...
	allowHttp: process.env.NODE_ENV === 'development',
});
```
