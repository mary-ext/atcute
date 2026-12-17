---
'@atcute/xrpc-server': minor
---

add support for `xrpc.v1.json` and `xrpc.v1.cbor` subscription frames, negotiated via
`Sec-WebSocket-Protocol`

subscriptions negotiate all built-in encodings (`xrpc.v0.cbor`, `xrpc.v1.cbor`, `xrpc.v1.json`) by
default and fall back to the lexicon-declared `subprotocol` (or `xrpc.v0.cbor`). pass `subprotocols`
to restrict which encodings an endpoint accepts:

```ts
router.addSubscription(subscribeEvents, {
	subprotocols: ['xrpc.v1.json'],
	async *handler({ subprotocol }) {
		// ...
	},
});
```
