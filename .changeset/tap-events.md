---
'@atcute/tap': major
---

rename event properties to match `@atcute/jetstream`

| v2         | v3          |
| ---------- | ----------- |
| `type`     | `kind`      |
| `action`   | `operation` |
| `isActive` | `active`    |

records now have a `uri`. `handle` is omitted from identity events if Tap hasn't resolved it yet.
