---
'@atcute/tap': major
---

rename event types, and drop `defs`

| v2                                             | v3                  |
| ---------------------------------------------- | ------------------- |
| `TapIdentityEvent`                             | `IdentityEvent`     |
| `TapRecordCreateEvent`, `TapRecordUpdateEvent` | `PutRecordEvent`    |
| `TapRecordDeleteEvent`                         | `DeleteRecordEvent` |
| `TapRecordEvent`                               | `RecordEvent`       |
| `TapRepoStatus`                                | `AccountStatus`     |
