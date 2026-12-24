---
'@atcute/labeler': major
---

replace `applyLabel()`, `applyLabels()`, and `LabelStore` with `LabelSource` and `notify()`

labels are now written by the application, which allows doing so in the same transaction as other
data. see the README for a SQLite example. `MemoryLabelStore` is gone.

```ts
// before
const labeler = new Labeler({ serviceDid, signingKey, store });
await labeler.applyLabel({ uri, value: 'spam' });

// after
const labeler = new Labeler({ did, signingKey, source });
db.prepare(`insert into labels (uri, val, cts) values (?, ?, ?)`).run(uri, 'spam', cts);
labeler.notify();
```
