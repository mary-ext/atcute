---
'@atcute/tap': major
---

rename and split up the subscription options

| v2                                       | v3                                       |
| ---------------------------------------- | ---------------------------------------- |
| `onConnectionOpen`                       | `onOpen`                                 |
| `onConnectionClose`, `onConnectionError` | `onInterrupt`                            |
| `onError`                                | `onSkip`                                 |
| `ws`                                     | `WebSocket`, `backoff`, `connectTimeout` |

`validateEvents` and `updateOptions()` are gone.
