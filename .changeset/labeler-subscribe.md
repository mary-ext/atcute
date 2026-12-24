---
'@atcute/labeler': major
---

replace `subscribeLabels()` with `subscribe()`, which can be returned from `@atcute/xrpc-server`
handlers directly

messages now include `$type`, and `FutureCursorError` is replaced by `XRPCSubscriptionError`.
`@atcute/xrpc-server` is now a peer dependency.

```ts
// before
router.addSubscription(ComAtprotoLabelSubscribeLabels, {
	async *handler({ params, signal }) {
		try {
			for await (const event of labeler.subscribeLabels({ cursor: params.cursor, signal })) {
				yield { $type: 'com.atproto.label.subscribeLabels#labels', ...event };
			}
		} catch (err) {
			if (err instanceof FutureCursorError) {
				throw new XRPCSubscriptionError({ error: 'FutureCursor' });
			}
			throw err;
		}
	},
});

// after
router.addSubscription(ComAtprotoLabelSubscribeLabels, {
	handler: ({ params, signal }) => labeler.subscribe({ cursor: params.cursor, signal }),
});
```
