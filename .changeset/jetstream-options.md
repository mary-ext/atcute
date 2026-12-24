---
'@atcute/jetstream': major
---

rename and split up the options of `subscribeEvents()`

| v3                                       | v4                                                   |
| ---------------------------------------- | ---------------------------------------------------- |
| `onConnectionOpen`                       | `onOpen`                                             |
| `onConnectionClose`, `onConnectionError` | `onInterrupt`                                        |
| `onError`                                | `onInvalidMessage`, or thrown if it can't be retried |
| `ws`                                     | `WebSocket`, `backoff`, `connectTimeout`, `recover`  |

`validateEvents` is gone, and `FirehoseError` is now `SubscriptionError`.
